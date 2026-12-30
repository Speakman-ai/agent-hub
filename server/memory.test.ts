// Reconciliation flows. These intentionally do not exercise engine
// selection — that's covered in `engine-resolver.test.ts`
// and `engine-availability.test.ts`. Here we mock both the resolver and
// the one-shot spawn so the tests can focus on prompt assembly, the
// NO_CHANGES_NEEDED short-circuit, the size-guard, the .bak backup, and
// the reconciliation mutex.

import { vi, type Mock } from 'vitest';
import { mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'fs';
import path from 'path';
import os from 'os';

vi.mock('./engine-resolver.js', async () => {
  const actual =
    await vi.importActual<typeof import('./engine-resolver.js')>('./engine-resolver.js');
  return {
    ...actual,
    // Default — succeed with claude-code. Individual tests can override
    // via `(resolveOneShotEngine as Mock).mockImplementationOnce(...)`.
    resolveOneShotEngine: vi.fn(async () => ({
      engine: 'claude-code' as const,
      model: 'claude-sonnet-4-5',
      fallbackUsed: false,
      availability: {} as never,
    })),
  };
});

vi.mock('./one-shot-spawn.js', () => ({
  runOneShotPrompt: vi.fn(),
}));

const { resolveOneShotEngine, NoEnginesAvailableError } = await import('./engine-resolver.js');
const { runOneShotPrompt } = await import('./one-shot-spawn.js');
const { reconcileMemoryAfterSession, reconcileMemoryFromWiki, localDateStr, updateMemory } =
  await import('./memory.js');
const { readMemoryStore, memoryStorePath } = await import('./memory-entries.js');

const runOneShotMock = runOneShotPrompt as Mock;
const resolveMock = resolveOneShotEngine as Mock;

function setupRunReturn(output: string): void {
  // `runOneShotPrompt` trims its return value in production — mirror
  // that here so tests model the real return shape.
  runOneShotMock.mockImplementation(async () => output.trim());
}

function setupRunReject(message: string): void {
  runOneShotMock.mockImplementation(async () => {
    throw new Error(message);
  });
}

const DEFAULT_OPTS = {
  // The resolver is mocked, so we only need an object that satisfies the
  // type — none of these fields are read in the test path.
  cfg: {} as never,
  spawnEnv: {} as NodeJS.ProcessEnv,
  cwd: '/tmp',
};

let tmpDir: string;

beforeEach(() => {
  tmpDir = path.join(
    os.tmpdir(),
    `memory-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  mkdirSync(tmpDir, { recursive: true });
  runOneShotMock.mockReset();
  resolveMock.mockReset();
  // Default resolver behaviour: claude-code, no fallback.
  resolveMock.mockImplementation(async () => ({
    engine: 'claude-code' as const,
    model: 'claude-sonnet-4-5',
    fallbackUsed: false,
    availability: {} as never,
  }));
});

afterEach(() => {
  if (tmpDir && existsSync(tmpDir)) {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

describe('localDateStr', () => {
  it('formats a date as YYYY-MM-DD using local timezone', () => {
    const d = new Date(2025, 5, 15, 12, 0, 0);
    expect(localDateStr(d)).toBe('2025-06-15');
  });

  it('zero-pads single-digit months and days', () => {
    const d = new Date(2025, 0, 5, 12, 0, 0);
    expect(localDateStr(d)).toBe('2025-01-05');
  });

  it('uses local date, not UTC date', () => {
    const d = new Date(2025, 0, 1, 0, 30, 0);
    const result = localDateStr(d);
    expect(result).toBe('2025-01-01');
  });

  it('defaults to current date when called with no arguments', () => {
    const result = localDateStr();
    const now = new Date();
    const expected = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    expect(result).toBe(expected);
  });
});

describe('reconcileMemoryAfterSession', () => {
  describe('early returns', () => {
    it('returns immediately if workspace is falsy', async () => {
      await reconcileMemoryAfterSession(undefined, 'some summary', DEFAULT_OPTS);
      expect(runOneShotMock).not.toHaveBeenCalled();
    });

    it('returns immediately if sessionSummary is falsy', async () => {
      await reconcileMemoryAfterSession(tmpDir, '', DEFAULT_OPTS);
      expect(runOneShotMock).not.toHaveBeenCalled();
    });

    it('returns immediately if MEMORY.md does not exist', async () => {
      await reconcileMemoryAfterSession(tmpDir, 'some summary', DEFAULT_OPTS);
      expect(runOneShotMock).not.toHaveBeenCalled();
    });

    it('returns immediately if MEMORY.md is empty', async () => {
      writeFileSync(path.join(tmpDir, 'MEMORY.md'), '   \n  ', 'utf-8');
      await reconcileMemoryAfterSession(tmpDir, 'some summary', DEFAULT_OPTS);
      expect(runOneShotMock).not.toHaveBeenCalled();
    });
  });

  describe('NO_CHANGES_NEEDED detection', () => {
    it('does not overwrite MEMORY.md when the model responds NO_CHANGES_NEEDED', async () => {
      const original = '# Memory\n\nSome existing content here that is long enough.';
      writeFileSync(path.join(tmpDir, 'MEMORY.md'), original, 'utf-8');
      setupRunReturn('NO_CHANGES_NEEDED');

      await reconcileMemoryAfterSession(tmpDir, 'session summary', DEFAULT_OPTS);

      const after = readFileSync(path.join(tmpDir, 'MEMORY.md'), 'utf-8');
      expect(after).toBe(original);
    });

    it('does not overwrite when response contains NO_CHANGES_NEEDED among other text', async () => {
      const original = '# Memory\n\nSome existing content here that is long enough.';
      writeFileSync(path.join(tmpDir, 'MEMORY.md'), original, 'utf-8');
      setupRunReturn('After review: NO_CHANGES_NEEDED for this file.');

      await reconcileMemoryAfterSession(tmpDir, 'session summary', DEFAULT_OPTS);

      const after = readFileSync(path.join(tmpDir, 'MEMORY.md'), 'utf-8');
      expect(after).toBe(original);
    });
  });

  describe('delta replies', () => {
    const FILE = '# Memory\n\n## Key Decisions\n\n- Port is 3051\n- Use SQLite in WAL mode\n';

    function seeded(): { ids: Record<string, string> } {
      writeFileSync(path.join(tmpDir, 'MEMORY.md'), FILE, 'utf-8');
      updateMemory(tmpDir, FILE);
      const store = readMemoryStore(memoryStorePath(tmpDir));
      return { ids: Object.fromEntries(store.entries.map((e) => [e.text, e.id])) };
    }

    it('rejects a whole-file rewrite reply without touching the entries', async () => {
      const { ids } = seeded();
      const before = readFileSync(path.join(tmpDir, 'MEMORY.md'), 'utf-8');
      setupRunReturn('# Memory\n\nA complete rewrite of the file that drops every fact.');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      await reconcileMemoryAfterSession(tmpDir, 'session summary', DEFAULT_OPTS);

      expect(readFileSync(path.join(tmpDir, 'MEMORY.md'), 'utf-8')).toBe(before);
      const store = readMemoryStore(memoryStorePath(tmpDir));
      expect(
        store.entries
          .filter((e) => e.status === 'active')
          .map((e) => e.id)
          .sort(),
      ).toEqual(Object.values(ids).sort());
      expect(warn.mock.calls.join(' ')).toContain('not valid deltas');
      warn.mockRestore();
    });

    it('applies add, update and retire deltas by id', async () => {
      const { ids } = seeded();
      setupRunReturn(
        JSON.stringify({
          deltas: [
            { op: 'update', id: ids['Port is 3051'], text: 'Port is 4000' },
            { op: 'add', text: 'Deploys run on PM2', section: 'Key Decisions' },
          ],
        }),
      );

      await reconcileMemoryAfterSession(tmpDir, 'session summary', {
        ...DEFAULT_OPTS,
        sessionId: 'sess-1',
      });

      const after = readFileSync(path.join(tmpDir, 'MEMORY.md'), 'utf-8');
      expect(after).toContain(`- [${ids['Port is 3051']}] Port is 4000`);
      expect(after).toMatch(/- \[mem-[0-9a-f]{8}\] Deploys run on PM2/);
      expect(after).toContain('Use SQLite in WAL mode');
      const store = readMemoryStore(memoryStorePath(tmpDir));
      const port = store.entries.find((e) => e.id === ids['Port is 3051'])!;
      expect(port.history.at(-1)).toMatchObject({ action: 'updated', text: 'Port is 3051' });
      const added = store.entries.find((e) => e.text === 'Deploys run on PM2')!;
      expect(added).toMatchObject({ source: 'session', sourceRef: 'sess-1' });
    });

    it('rejects deltas for an entry a person edited while the model was running', async () => {
      const { ids } = seeded();
      const portId = ids['Port is 3051']!;
      const sqliteId = ids['Use SQLite in WAL mode']!;
      runOneShotMock.mockImplementation(async () => {
        // A Memory page save lands while the model reply is pending.
        const file = readFileSync(path.join(tmpDir, 'MEMORY.md'), 'utf-8');
        updateMemory(tmpDir, file.replace('Port is 3051', 'Port is 5000 (hand edit)'));
        return JSON.stringify({
          deltas: [
            { op: 'update', id: portId, text: 'Port is 4000' },
            { op: 'retire', id: portId, reason: 'stale' },
            { op: 'confirm', id: sqliteId },
          ],
        });
      });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      await reconcileMemoryAfterSession(tmpDir, 'session summary', DEFAULT_OPTS);

      const after = readFileSync(path.join(tmpDir, 'MEMORY.md'), 'utf-8');
      expect(after).toContain(`- [${portId}] Port is 5000 (hand edit)`);
      const port = readMemoryStore(memoryStorePath(tmpDir)).entries.find((e) => e.id === portId)!;
      expect(port.status).toBe('active');
      expect(warn.mock.calls.join(' ')).toContain('changed since the model saw it');
      warn.mockRestore();
    });

    it('shows hand-written prose and tables to the model as context', async () => {
      writeFileSync(
        path.join(tmpDir, 'MEMORY.md'),
        '# Memory\n\nDeploys need Owner approval.\n\n| svc | port |\n| --- | ---- |\n| api | 3051 |\n\n- A bullet fact\n',
        'utf-8',
      );
      setupRunReturn('{"deltas":[]}');

      const spend = { projectId: 'p1', agentId: 'a1' };
      await reconcileMemoryAfterSession(tmpDir, 'session summary', { ...DEFAULT_OPTS, spend });

      expect(runOneShotMock.mock.calls[0]![0]).toMatchObject({ spend });
      const prompt = (runOneShotMock.mock.calls[0]![0] as { prompt: string }).prompt;
      expect(prompt).toContain('Deploys need Owner approval.');
      expect(prompt).toContain('| api | 3051 |');
    });

    it('migrates an existing file into entries on first touch, keeping prose', async () => {
      writeFileSync(path.join(tmpDir, 'MEMORY.md'), FILE, 'utf-8');
      setupRunReturn('{"deltas":[]}');

      await reconcileMemoryAfterSession(tmpDir, 'session summary', DEFAULT_OPTS);

      const after = readFileSync(path.join(tmpDir, 'MEMORY.md'), 'utf-8');
      expect(after).toMatch(
        /^# Memory\n\n## Key Decisions\n\n- \[mem-[0-9a-f]{8}\] Port is 3051\n/,
      );
      const prompt = (runOneShotMock.mock.calls[0]![0] as { prompt: string }).prompt;
      expect(prompt).toMatch(/\[mem-[0-9a-f]{8}\] \(section: Key Decisions\) Port is 3051/);
    });
  });

  describe('error handling', () => {
    it('does not overwrite MEMORY.md when the runner rejects', async () => {
      const original = '# Memory\n\nSome existing content that should not be changed.';
      writeFileSync(path.join(tmpDir, 'MEMORY.md'), original, 'utf-8');
      setupRunReject('Something went wrong');

      await reconcileMemoryAfterSession(tmpDir, 'session summary', DEFAULT_OPTS);

      const after = readFileSync(path.join(tmpDir, 'MEMORY.md'), 'utf-8');
      expect(after).toBe(original);
    });

    it('handles NoEnginesAvailableError without overwriting MEMORY.md', async () => {
      const original = '# Memory\n\nExisting content that must remain when no engines are set up.';
      writeFileSync(path.join(tmpDir, 'MEMORY.md'), original, 'utf-8');
      // The resolver throws NoEnginesAvailableError when nothing is authed.
      resolveMock.mockImplementationOnce(async () => {
        throw new NoEnginesAvailableError({} as never);
      });
      const consoleErrSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      await reconcileMemoryAfterSession(tmpDir, 'session summary', DEFAULT_OPTS);

      const after = readFileSync(path.join(tmpDir, 'MEMORY.md'), 'utf-8');
      expect(after).toBe(original);
      // The catch block tags the no-engines case distinctly so ops can
      // tell it apart from a generic spawn failure.
      expect(consoleErrSpy).toHaveBeenCalledWith(
        expect.stringContaining('No AI engine credentials available'),
        expect.any(String),
      );
      consoleErrSpy.mockRestore();
    });

    it('logs a transient quota 429 at warn level with a concise one-liner (not error)', async () => {
      const original = '# Memory\n\nUntouched on a transient quota failure.';
      writeFileSync(path.join(tmpDir, 'MEMORY.md'), original, 'utf-8');
      // Mimic the real gemini-cli rejection: raw multi-line stderr + an
      // `engine` tag (set by one-shot-spawn on the rejection Error).
      runOneShotMock.mockImplementation(async () => {
        throw Object.assign(
          new Error(
            'Warning: 256-color support not detected.\nTerminalQuotaError: You have exhausted your daily quota on this model.\n    at classifyGoogleError (chunk.js:1:1)\nAn unexpected critical error occurred:[object Object]',
          ),
          { engine: 'gemini-cli' },
        );
      });
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      await reconcileMemoryAfterSession(tmpDir, 'session summary', DEFAULT_OPTS);

      expect(readFileSync(path.join(tmpDir, 'MEMORY.md'), 'utf-8')).toBe(original);
      // Best-effort task: a transient quota error is a warn, never an error.
      expect(errSpy).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledTimes(1);
      const line = (warnSpy.mock.calls[0] as string[]).join(' ');
      expect(line).toContain('[Memory Reconciliation]');
      expect(line).toContain('429');
      // The noisy stderr never reaches the log line.
      expect(line).not.toContain('[object Object]');
      expect(line).not.toContain('256-color');
      expect(line).not.toMatch(/\bat classifyGoogleError/);
      warnSpy.mockRestore();
      errSpy.mockRestore();
    });

    it('logs a generic spawn failure at error level with a concise summary', async () => {
      writeFileSync(path.join(tmpDir, 'MEMORY.md'), '# Memory\n\nContent.', 'utf-8');
      setupRunReject('Boom: the model returned a 500\n    at frame (x.js:1:1)');
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      await reconcileMemoryAfterSession(tmpDir, 'session summary', DEFAULT_OPTS);

      expect(warnSpy).not.toHaveBeenCalled();
      expect(errSpy).toHaveBeenCalledTimes(1);
      const line = (errSpy.mock.calls[0] as string[]).join(' ');
      expect(line).toContain('[Memory Reconciliation] Failed:');
      expect(line).toContain('Boom: the model returned a 500');
      expect(line).not.toMatch(/\bat frame/);
      warnSpy.mockRestore();
      errSpy.mockRestore();
    });
  });
});

describe('reconcileMemoryFromWiki', () => {
  const sampleWikiPages = [
    { title: 'Architecture', content: 'Service mesh with gRPC', category: 'Technical' },
  ];

  describe('early returns', () => {
    it('returns immediately if workspace is falsy', async () => {
      await reconcileMemoryFromWiki(undefined, sampleWikiPages, DEFAULT_OPTS);
      expect(runOneShotMock).not.toHaveBeenCalled();
    });

    it('returns immediately if wikiPages is empty', async () => {
      await reconcileMemoryFromWiki(tmpDir, [], DEFAULT_OPTS);
      expect(runOneShotMock).not.toHaveBeenCalled();
    });

    it('returns immediately if MEMORY.md does not exist', async () => {
      await reconcileMemoryFromWiki(tmpDir, sampleWikiPages, DEFAULT_OPTS);
      expect(runOneShotMock).not.toHaveBeenCalled();
    });

    it('returns immediately if MEMORY.md is empty', async () => {
      writeFileSync(path.join(tmpDir, 'MEMORY.md'), '  \n', 'utf-8');
      await reconcileMemoryFromWiki(tmpDir, sampleWikiPages, DEFAULT_OPTS);
      expect(runOneShotMock).not.toHaveBeenCalled();
    });
  });

  describe('NO_CHANGES_NEEDED', () => {
    it('does not overwrite when the model says no changes needed', async () => {
      const original = '# Memory\n\nExisting wiki-derived content, long enough to pass checks.';
      writeFileSync(path.join(tmpDir, 'MEMORY.md'), original, 'utf-8');
      setupRunReturn('NO_CHANGES_NEEDED');

      await reconcileMemoryFromWiki(tmpDir, sampleWikiPages, DEFAULT_OPTS);

      const after = readFileSync(path.join(tmpDir, 'MEMORY.md'), 'utf-8');
      expect(after).toBe(original);
    });
  });

  describe('successful update', () => {
    it('applies a confirm delta with a fallback engine', async () => {
      resolveMock.mockImplementationOnce(async () => ({
        engine: 'cursor-agent' as const,
        model: 'auto',
        fallbackUsed: true,
        fallbackFromReason: 'claude-code:no-credentials',
        availability: {} as never,
      }));
      writeFileSync(path.join(tmpDir, 'MEMORY.md'), '# Memory\n\n- Uses gRPC\n', 'utf-8');
      updateMemory(tmpDir, '# Memory\n\n- Uses gRPC\n');
      const [entry] = readMemoryStore(memoryStorePath(tmpDir)).entries;
      const old = '2020-01-01T00:00:00.000Z';
      writeFileSync(
        memoryStorePath(tmpDir),
        JSON.stringify({ entries: [{ ...entry, lastConfirmedAt: old }] }),
      );
      setupRunReturn(`\`\`\`json\n{"deltas":[{"op":"confirm","id":"${entry!.id}"}]}\n\`\`\``);

      await reconcileMemoryFromWiki(tmpDir, sampleWikiPages, DEFAULT_OPTS);

      const [after] = readMemoryStore(memoryStorePath(tmpDir)).entries;
      expect(after!.lastConfirmedAt).not.toBe(old);
      expect(after!.text).toBe('Uses gRPC');
    });

    it('adds wiki facts with source wiki', async () => {
      writeFileSync(path.join(tmpDir, 'MEMORY.md'), '# Memory\n\n- Uses gRPC\n', 'utf-8');
      setupRunReturn('{"deltas":[{"op":"add","text":"Service mesh is Istio"}]}');

      await reconcileMemoryFromWiki(tmpDir, sampleWikiPages, DEFAULT_OPTS);

      const after = readFileSync(path.join(tmpDir, 'MEMORY.md'), 'utf-8');
      expect(after).toMatch(/## Notes\n- \[mem-[0-9a-f]{8}\] Service mesh is Istio\n$/);
      const added = readMemoryStore(memoryStorePath(tmpDir)).entries.find(
        (e) => e.text === 'Service mesh is Istio',
      );
      expect(added?.source).toBe('wiki');
    });

    it('skips the sync (no overwrite) when the resolver throws NoEnginesAvailableError', async () => {
      const original = '# Memory\n\nExisting content that must remain when no engines are set up.';
      writeFileSync(path.join(tmpDir, 'MEMORY.md'), original, 'utf-8');
      resolveMock.mockImplementationOnce(async () => {
        throw new NoEnginesAvailableError({} as never);
      });
      const consoleErrSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      await reconcileMemoryFromWiki(tmpDir, sampleWikiPages, DEFAULT_OPTS);

      const after = readFileSync(path.join(tmpDir, 'MEMORY.md'), 'utf-8');
      expect(after).toBe(original);
      expect(consoleErrSpy).toHaveBeenCalledWith(
        expect.stringContaining('No AI engine credentials available'),
        expect.any(String),
      );
      consoleErrSpy.mockRestore();
    });
  });
});

describe('mutex serialization', () => {
  it('serializes concurrent reconciliations (second sees the entry the first added)', async () => {
    writeFileSync(path.join(tmpDir, 'MEMORY.md'), '# Memory\n\n- Original fact\n', 'utf-8');

    let callCount = 0;
    const prompts: string[] = [];
    runOneShotMock.mockImplementation(async (args: { prompt: string }) => {
      callCount += 1;
      const me = callCount;
      prompts.push(args.prompt);
      await new Promise((resolve) => setTimeout(resolve, me === 1 ? 30 : 5));
      return JSON.stringify({ deltas: [{ op: 'add', text: `Fact from call ${me}` }] });
    });

    await Promise.all([
      reconcileMemoryAfterSession(tmpDir, 'summary 1', DEFAULT_OPTS),
      reconcileMemoryAfterSession(tmpDir, 'summary 2', DEFAULT_OPTS),
    ]);

    expect(runOneShotMock).toHaveBeenCalledTimes(2);
    expect(prompts[1]).toContain('Fact from call 1');
    const after = readFileSync(path.join(tmpDir, 'MEMORY.md'), 'utf-8');
    expect(after).toContain('Fact from call 1');
    expect(after).toContain('Fact from call 2');
    expect(after).toContain('Original fact');
  });
});

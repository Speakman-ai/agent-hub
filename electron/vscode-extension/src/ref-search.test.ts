import { describe, expect, it, vi } from 'vitest';
import {
  CancellationTokenSource,
  commands,
  Position,
  Range,
  Uri,
  window,
  workspace,
} from '../test/vscode-mock.js';
import {
  EDITOR_BRIDGE_MAX_BODY_BYTES,
  messageBytes,
  type EditorBridgeRequest,
  type RefQuery,
} from '../../code-mode-editor-protocol.js';
import {
  takeVisible,
  answerRefQuery,
  excludeGlob,
  expandBraces,
  fileGlob,
  fitAnswer,
  inSkippedDir,
  registerRefSearch,
  vscodeRefSearchHost,
  type RefSearchHost,
  type SymbolHit,
} from './ref-search.js';

const FOLDER = '/work/s1';
const abs = (rel: string) => `${FOLDER}/${rel}`;
const never = { isCancellationRequested: false };

/** Whether `rel` matches one entry of the flat `{a,b}` exclude glob, for the globs used here. */
function excluded(exclude: string, rel: string): boolean {
  return exclude
    .slice(1, -1)
    .split(',')
    .some((g) => {
      const dir = /^\*\*\/(.+)\/\*\*$/.exec(g);
      if (dir) return `/${rel}`.includes(`/${dir[1]}/`);
      if (g.endsWith('/**')) return rel.startsWith(g.slice(0, -2));
      if (g.startsWith('**/')) return rel === g.slice(3) || rel.endsWith(`/${g.slice(3)}`);
      return rel === g;
    });
}

/**
 * Models `workspace.findFiles` over `files` in order: an exact `{a,b}` list
 * include returns those files, any other include returns all; `exclude` is
 * applied, then the result stops at `max`.
 */
function fakeFindFiles(files: string[]) {
  return vi.fn(async (include: string, exclude: string, max: number) => {
    const literal = include.startsWith('{')
      ? new Set(
          include
            .slice(1, -1)
            .split(',')
            .map((g) => g.replace(/\[(.)\]/g, '$1')),
        )
      : null;
    return files
      .filter((r) => (!literal || literal.has(r)) && !excluded(exclude, r))
      .slice(0, max)
      .map(abs);
  });
}

function host(
  over: Partial<RefSearchHost> & {
    files?: string[];
    filesExcludeSetting?: Record<string, unknown>;
  } = {},
): RefSearchHost {
  return {
    findFiles: fakeFindFiles(over.files ?? []),
    filesExclude: () => over.filesExcludeSetting ?? { '**/.git': true },
    workspaceSymbols: vi.fn(async () => undefined),
    openFiles: () => [],
    recentFiles: () => [],
    ignored: vi.fn(async () => new Set<string>()),
    ignoredDirs: async () => [],
    activeEditor: () => null,
    ...over,
  };
}

const search = (query: string, kind: 'all' | 'file' | 'symbol' = 'all'): RefQuery => ({
  searchId: 's1',
  op: 'search',
  query,
  kind,
  limit: 50,
});

describe('fileGlob', () => {
  it('matches the last segment as a case-insensitive subsequence', () => {
    expect(fileGlob('msgIn')).toBe('**/*[mM]*[sS]*[gG]*[iI]*[nN]*');
    expect(fileGlob('src/ab')).toBe('**/*[aA]*[bB]*');
    expect(fileGlob('')).toBe('**/*');
  });

  it('never passes glob syntax through', () => {
    expect(fileGlob('a{b}[c]*')).toBe('**/*[aA]*?*[bB]*?*?*[cC]*?*?*');
  });
});

describe('file search', () => {
  it('ranks name matches first, then open and recent files among equals', async () => {
    const h = host({
      files: ['lib/other/message.ts', 'src/MessageInput.tsx', 'docs/message.md', 'x/mess-age.ts'],
      openFiles: () => [abs('docs/message.md')],
    });
    const answer = await answerRefQuery(h, FOLDER, search('message'), never);
    expect(answer.items.map((i) => i.path)).toEqual([
      'docs/message.md',
      'lib/other/message.ts',
      'src/MessageInput.tsx',
      'x/mess-age.ts',
    ]);
    expect(answer.items[1]).toEqual({
      kind: 'file',
      name: 'message.ts',
      path: 'lib/other/message.ts',
    });
  });

  it('drops dependency and build folders and git-ignored files', async () => {
    const ignored = vi.fn(async (paths: string[]) => new Set(paths.filter((p) => p === 'gen.ts')));
    const h = host({
      files: ['node_modules/x/gen.ts', 'dist/gen.ts', 'gen.ts', 'src/gen.ts'],
      ignored,
    });
    const answer = await answerRefQuery(h, FOLDER, search('gen'), never);
    expect(answer.items.map((i) => i.path)).toEqual(['src/gen.ts']);
    expect(ignored).toHaveBeenCalledWith(['gen.ts', 'src/gen.ts']);
    expect(inSkippedDir('a/node_modules/b.ts')).toBe(true);
    expect(inSkippedDir('node_modules.ts')).toBe(false);
  });

  it('never returns a path outside the worktree', async () => {
    const h = host({ findFiles: async () => ['/elsewhere/a.ts', abs('a.ts')] });
    const answer = await answerRefQuery(h, FOLDER, search('a'), never);
    expect(answer.items.map((i) => i.path)).toEqual(['a.ts']);
  });

  it('lists open, then recent files for an empty query', async () => {
    const h = host({
      files: ['a.ts', 'b.ts'],
      openFiles: () => [abs('b.ts'), '/elsewhere/c.ts'],
      recentFiles: () => [abs('a.ts'), abs('b.ts')],
    });
    const answer = await answerRefQuery(h, FOLDER, search(''), never);
    expect(answer.items.map((i) => i.path)).toEqual(['b.ts', 'a.ts']);
    expect(h.workspaceSymbols).not.toHaveBeenCalled();
  });

  it('applies files.exclude, skipped folders and git ignores to open and recent files', async () => {
    const h = host({
      files: ['src/a.ts', 'secret/env.ts', 'gen/out.ts', 'node_modules/x/i.ts', 'odd[1].ts'],
      filesExcludeSetting: { '**/secret': false, '{secret,private}/**': true, '**/.git': true },
      openFiles: () =>
        ['secret/env.ts', 'gen/out.ts', 'node_modules/x/i.ts', 'src/a.ts', 'odd[1].ts'].map(abs),
      ignored: vi.fn(async (paths: string[]) => new Set(paths.filter((p) => p.startsWith('gen/')))),
    });
    const empty = await answerRefQuery(h, FOLDER, search(''), never);
    expect(empty.items.map((i) => i.path)).toEqual(['src/a.ts', 'odd[1].ts']);
    // Typing the name of a hidden open file does not bring it back either.
    const typed = await answerRefQuery(h, FOLDER, search('env'), never);
    expect(typed.items).toEqual([]);
  });

  it('keeps looking past more than 90 higher-ranked ignored matches', async () => {
    const generated = Array.from({ length: 150 }, (_, i) => `gen/util${i}.ts`);
    const h = host({
      files: [...generated, 'src/deep/folder/ut-il.ts'],
      ignored: vi.fn(async (paths: string[]) => new Set(paths.filter((p) => p.startsWith('gen/')))),
    });
    const answer = await answerRefQuery(h, FOLDER, search('util', 'file'), never);
    expect(answer.items.map((i) => i.path)).toEqual(['src/deep/folder/ut-il.ts']);
  });

  it('excludes git-ignored folders during discovery so they cannot fill the candidate cap', async () => {
    const generated = Array.from({ length: 2500 }, (_, i) => `gen/util${i}.ts`);
    const h = host({
      files: [...generated, 'src/util.ts'],
      ignoredDirs: async () => ['gen'],
      ignored: vi.fn(async (paths: string[]) => new Set(paths.filter((p) => p.startsWith('gen/')))),
    });
    const answer = await answerRefQuery(h, FOLDER, search('util', 'file'), never);
    expect(answer.items.map((i) => i.path)).toEqual(['src/util.ts']);
  });

  it('excludes skipped folders during discovery so they cannot fill the candidate cap', async () => {
    const deps = Array.from({ length: 2500 }, (_, i) => `node_modules/p${i}/util.ts`);
    const h = host({ files: [...deps, 'dist/util.js', 'src/util.ts'] });
    const answer = await answerRefQuery(h, FOLDER, search('util'), never);
    expect(answer.items.map((i) => i.path)).toEqual(['src/util.ts']);
    const exclude = (h.findFiles as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
    expect(exclude).toContain('**/node_modules/**');
    expect(exclude).toContain('**/.git');
  });

  it('still offers a matching open file when the search hits its cap', async () => {
    const many = Array.from({ length: 2500 }, (_, i) => `lib/util${i}.ts`);
    const h = host({ files: [...many, 'src/util.ts'], openFiles: () => [abs('src/util.ts')] });
    const answer = await answerRefQuery(h, FOLDER, search('util'), never);
    expect(answer.items[0].path).toBe('src/util.ts');
  });

  it('caps the files it returns', async () => {
    const files = Array.from({ length: 80 }, (_, i) => `src/f${i}.ts`);
    const answer = await answerRefQuery(host({ files }), FOLDER, search('f', 'file'), never);
    expect(answer.items).toHaveLength(30);
  });

  it('keeps the answer inside one bridge message', () => {
    const long = `${'d/'.repeat(1500)}a.ts`;
    const items = Array.from({ length: 50 }, () => ({
      kind: 'file' as const,
      name: 'a.ts',
      path: long,
    }));
    const fitted = fitAnswer({ searchId: 's', items, active: null, symbols: false });
    expect(fitted.items.length).toBeLessThan(50);
    expect(messageBytes({ type: 'refAnswer', answer: fitted })).toBeLessThanOrEqual(
      EDITOR_BRIDGE_MAX_BODY_BYTES,
    );
  });
});

describe('symbol search', () => {
  const hit = (name: string, rel: string, start: number, end: number): SymbolHit => ({
    name,
    container: 'Widget',
    kind: 'Function',
    filePath: abs(rel),
    startLine: start,
    endLine: end,
  });

  it('returns symbols with 1-based line ranges after the files', async () => {
    const h = host({
      files: ['src/render.ts', 'src/view.ts'],
      workspaceSymbols: async () => [
        hit('render', 'src/view.ts', 119, 163),
        hit('x', '/out/y.ts', 1, 2),
      ],
    });
    const answer = await answerRefQuery(h, FOLDER, search('render'), never);
    expect(answer.symbols).toBe(true);
    expect(answer.items).toEqual([
      { kind: 'file', name: 'render.ts', path: 'src/render.ts' },
      {
        kind: 'symbol',
        name: 'render',
        path: 'src/view.ts',
        container: 'Widget',
        symbolKind: 'Function',
        startLine: 120,
        endLine: 164,
      },
    ]);
  });

  it('answers with files only when no provider answers', async () => {
    const h = host({ files: ['src/render.ts'], workspaceSymbols: async () => undefined });
    const answer = await answerRefQuery(h, FOLDER, search('render'), never);
    expect(answer.symbols).toBe(false);
    expect(answer.items.map((i) => i.kind)).toEqual(['file']);
  });

  it('does not wait for a slow provider', async () => {
    const h = host({
      files: ['src/render.ts'],
      workspaceSymbols: () => new Promise(() => {}),
    });
    const answer = await answerRefQuery(h, FOLDER, search('render'), never, {
      symbolTimeoutMs: 5,
    });
    expect(answer.items).toHaveLength(1);
    expect(answer.symbols).toBe(false);
  });

  it('skips files for a symbol-only search', async () => {
    const h = host({ files: ['a.ts'], workspaceSymbols: async () => [hit('alpha', 'a.ts', 0, 0)] });
    const answer = await answerRefQuery(h, FOLDER, search('a', 'symbol'), never);
    // The only file lookup is the visibility check of the symbol's file.
    expect(h.findFiles).toHaveBeenCalledTimes(1);
    expect((h.findFiles as ReturnType<typeof vi.fn>).mock.calls[0][0]).toBe('{a.ts}');
    expect(answer.items.map((i) => i.kind)).toEqual(['symbol']);
  });

  it('drops symbols in excluded, git-ignored or skipped files, and keeps lower-ranked visible ones', async () => {
    const ignoredHits = Array.from({ length: 250 }, (_, i) => hit('render', `gen/v${i}.ts`, 0, 1));
    const h = host({
      files: [
        ...ignoredHits.map((x) => x.filePath.slice(FOLDER.length + 1)),
        'private/k.ts',
        'src/ok.ts',
      ],
      filesExcludeSetting: { 'private/**': true },
      ignored: vi.fn(async (paths: string[]) => new Set(paths.filter((p) => p.startsWith('gen/')))),
      workspaceSymbols: async () => [
        ...ignoredHits,
        hit('render', 'private/k.ts', 0, 1),
        hit('render', 'node_modules/m/i.ts', 0, 1),
        hit('renderOk', 'src/ok.ts', 4, 9),
      ],
    });
    const answer = await answerRefQuery(h, FOLDER, search('render', 'symbol'), never);
    expect(answer.items.map((i) => `${i.name}@${i.path}`)).toEqual(['renderOk@src/ok.ts']);
  });
});

describe('takeVisible', () => {
  it('checks down the ranking in batches until it has enough', async () => {
    const ranked = Array.from({ length: 450 }, (_, i) => `p${i}`);
    const check = vi.fn(
      async (paths: string[]) => new Set(paths.filter((p) => Number(p.slice(1)) >= 420)),
    );
    const out = await takeVisible(ranked, (r) => r, 3, check, never);
    expect(out).toEqual(['p420', 'p421', 'p422']);
    expect(check.mock.calls.map((c) => (c[0] as string[]).length)).toEqual([200, 200, 50]);
  });

  it('stops checking once it has enough', async () => {
    const check = vi.fn(async (paths: string[]) => new Set(paths));
    const ranked = Array.from({ length: 500 }, (_, i) => `p${i}`);
    expect(await takeVisible(ranked, (r) => r, 2, check, never)).toEqual(['p0', 'p1']);
    expect(check).toHaveBeenCalledTimes(1);
  });
});

describe('active editor', () => {
  it('reports the file and selected lines on the same path as Send selection', async () => {
    const h = host({
      activeEditor: () => ({
        filePath: abs('src/a.ts'),
        selection: { start: new Position(9, 2), end: new Position(12, 0) },
      }),
    });
    const answer = await answerRefQuery(h, FOLDER, { searchId: 'a1', op: 'active' }, never);
    expect(answer).toEqual({
      searchId: 'a1',
      items: [],
      active: { path: 'src/a.ts', selection: { startLine: 10, endLine: 12 } },
      symbols: false,
    });
  });

  it('is null for a file outside the worktree', async () => {
    const h = host({ activeEditor: () => ({ filePath: '/tmp/x.ts', selection: null }) });
    const answer = await answerRefQuery(h, FOLDER, { searchId: 'a1', op: 'active' }, never);
    expect(answer.active).toBeNull();
  });
});

describe('vscode host', () => {
  it('searches with files.exclude applied and maps workspace symbols', async () => {
    workspace.findFiles.mockResolvedValueOnce([Uri.file(abs('a.ts'))]);
    const h = vscodeRefSearchHost(FOLDER, () => []);
    const token = new CancellationTokenSource().token;
    expect(await h.findFiles('**/*', '{**/dist/**}', 10, token)).toEqual([abs('a.ts')]);
    expect(workspace.findFiles).toHaveBeenLastCalledWith('**/*', '{**/dist/**}', 10, token);

    commands.executeCommand.mockResolvedValueOnce([
      {
        name: 'run',
        containerName: 'Job',
        kind: 11,
        location: {
          uri: Uri.file(abs('job.ts')),
          range: new Range(new Position(4, 0), new Position(9, 1)),
        },
      },
    ]);
    expect(await h.workspaceSymbols('run', token)).toEqual([
      {
        name: 'run',
        container: 'Job',
        kind: 'Function',
        filePath: abs('job.ts'),
        startLine: 4,
        endLine: 9,
      },
    ]);
    expect(commands.executeCommand).toHaveBeenLastCalledWith(
      'vscode.executeWorkspaceSymbolProvider',
      'run',
    );
  });

  it('reads open tabs', () => {
    window.tabGroups.all = [{ tabs: [{ input: { uri: Uri.file(abs('b.ts')) } }, { input: {} }] }];
    expect(vscodeRefSearchHost(FOLDER, () => []).openFiles()).toEqual([abs('b.ts')]);
    window.tabGroups.all = [];
  });
});

describe('registerRefSearch', () => {
  function context() {
    return { subscriptions: [] as unknown[] } as never;
  }

  it('posts the answer with the query id', async () => {
    const send = vi.fn(async (_msg: EditorBridgeRequest) => ({ ok: true as const }));
    const reg = registerRefSearch(context(), {
      send,
      folder: FOLDER,
      host: host({ files: ['a.ts'] }),
    });
    await reg.onQuery(search('a'));
    expect(send).toHaveBeenCalledWith({
      type: 'refAnswer',
      answer: {
        searchId: 's1',
        items: [{ kind: 'file', name: 'a.ts', path: 'a.ts' }],
        active: null,
        symbols: false,
      },
    });
  });

  it('cancels a running search when a newer one arrives and drops its answer', async () => {
    let release: (v: string[]) => void = () => {};
    const tokens: Array<{ isCancellationRequested: boolean }> = [];
    const h = host({
      findFiles: vi.fn((_g: string, _e: string, _m: number, token) => {
        tokens.push(token);
        return tokens.length === 1
          ? new Promise<string[]>((r) => (release = r))
          : Promise.resolve([abs('b.ts')]);
      }),
    });
    const send = vi.fn(async (_msg: EditorBridgeRequest) => ({ ok: true as const }));
    const reg = registerRefSearch(context(), { send, folder: FOLDER, host: h });
    const first = reg.onQuery({ ...search('a'), searchId: 'old' });
    await reg.onQuery({ ...search('b'), searchId: 'new' });
    expect(tokens[0].isCancellationRequested).toBe(true);
    release([abs('a.ts')]);
    await first;
    expect(send).toHaveBeenCalledTimes(1);
    expect((send.mock.calls[0][0] as { answer: { searchId: string } }).answer.searchId).toBe('new');
  });
});

describe('exclude glob', () => {
  it('folds files.exclude into one flat list with the skipped folders', () => {
    expect(expandBraces('a{b,c{d,e}}f')).toEqual(['abf', 'acdf', 'acef']);
    const glob = excludeGlob({
      '**/.git': true,
      '**/*.{js,map}': true,
      '**/off': false,
      '**/*.js': { when: '$(basename).ts' },
    });
    expect(glob.startsWith('{**/.git,**/*.js,**/*.map,')).toBe(true);
    expect(glob).toContain('**/node_modules/**');
    expect(glob).not.toContain('off');
    expect(
      glob
        .slice(1, -1)
        .split(',')
        .every((g) => !g.includes('{')),
    ).toBe(true);
  });
});

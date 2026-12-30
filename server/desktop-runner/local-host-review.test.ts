/**
 * Review turns and review diffs on the machine side of a desktop-run session.
 */
import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createLocalRunnerHost,
  DESKTOP_RUNNER_IPC_IN,
  ReviewTurnError,
  repoRelative,
  type HostOutboundMessage,
  type HostSessionRow,
  type LocalReviewTurnArgs,
  type LocalRunnerHostDeps,
} from './local-host.js';
import type { HubTurnFrame, ReviewDiffPayload } from '../../shared/utils/desktopRunnerProtocol.js';
import { LocalFinalizeGitError } from './local-finalize-git.js';
import type { EnginePreflight } from './engine-preflight.js';
import { CODEX_LAUNCHER_DUMP } from '../../shared/utils/__fixtures__/codexLauncherDump.js';

const HUB = 'https://hub.example.com';
const FOLDER = '/Users/ryan/code/agent-hub';

const diff: ReviewDiffPayload = {
  baseSha: 'a'.repeat(40),
  headSha: 'b'.repeat(40),
  changedFiles: ['server/foo.ts'],
  unifiedDiff: 'diff --git a/server/foo.ts b/server/foo.ts\n',
  omittedFileCount: 0,
  omittedFiles: [],
  severedPatch: false,
  diffDegraded: false,
  fileListUnavailable: false,
};

function makeDeps(overrides: Partial<LocalRunnerHostDeps> = {}) {
  const sessions = new Map<string, HostSessionRow>([
    [
      'cloud-s1',
      {
        id: 'cloud-s1',
        agent_id: 'local-dev',
        engine: 'codex',
        model: 'gpt',
        engine_session_id: 'resume-123',
      },
    ],
  ]);
  const sent: HostOutboundMessage[] = [];
  const deps: LocalRunnerHostDeps = {
    getProjects: () => [
      {
        id: 'local-proj',
        cwd: FOLDER,
        agents: [{ id: 'local-dev', role: 'dev', engine: 'codex' }],
        remoteLink: { hubId: 'hub-1', hubUrl: HUB, projectId: 'cloud-proj' },
      },
    ],
    getSession: (id) => sessions.get(id),
    createSession: vi.fn(),
    setSessionEngine: vi.fn(),
    setEngineSessionId: vi.fn(),
    isKnownEngine: (e) => e === 'claude-code' || e === 'codex',
    defaultModel: (e) => `${e}-default`,
    handleChat: vi.fn(async () => {}),
    handleCancel: vi.fn(),
    isSessionBusy: () => false,
    addBroadcastTap: () => () => {},
    setSystemPrompt: vi.fn(),
    clearSystemPrompt: vi.fn(),
    ptyHost: { attach: vi.fn(), get: vi.fn() },
    send: (msg) => sent.push(msg as HostOutboundMessage),
    logger: { warn: () => {} },
    ...overrides,
  };
  return { deps, sent, sessions };
}

function reviewTurn(overrides: Partial<HubTurnFrame> = {}): HubTurnFrame {
  return {
    type: 'turn',
    turnId: 'r1',
    sessionId: 'cloud-s1',
    remoteProjectId: 'cloud-proj',
    agentId: 'rev-1',
    agentRole: 'reviewer',
    engine: 'claude-code',
    model: 'opus',
    message: 'REVIEW PROMPT',
    systemPrompt: 'REVIEWER SYSTEM',
    cliSessionId: null,
    access: { readOnly: true, blockCodeMutationTools: true, blockGitWrites: true },
    automation: { source: 'reviewer', actingForUserId: 'u1', ref: 'run-1' },
    review: { userPrompt: 'REVIEW PROMPT', reviewCorpus: 'CORPUS', tailReminder: 'TAIL' },
    ...overrides,
  };
}

const inbound = (frame: unknown) => ({
  type: DESKTOP_RUNNER_IPC_IN,
  hubUrl: HUB,
  hubId: 'hub-1',
  frame,
});

const frames = (sent: HostOutboundMessage[]) => sent.map((m) => m.frame);

async function settled(sent: HostOutboundMessage[]) {
  await vi.waitFor(() =>
    expect(sent.some((m) => m.frame.type === 'turn-done' || m.frame.type === 'turn-error')).toBe(
      true,
    ),
  );
}

describe('review turns on the machine', () => {
  it('runs the reviewer CLI in the worktree as its own conversation and leaves the session alone', async () => {
    const runReviewTurn = vi.fn(async (args: LocalReviewTurnArgs) => {
      args.onText(`Reading ${FOLDER}/server/foo.ts`);
      return `Fine.\n<agenthub:review-verdict>{"verdict":"approved","threads":[{"file_path":"${FOLDER}/server/foo.ts","line_start":1,"line_end":1,"body":"ok"}]}</agenthub:review-verdict>`;
    });
    const t = makeDeps({ runReviewTurn });
    const host = createLocalRunnerHost(t.deps);
    host.handleMessage(inbound(reviewTurn()));
    await settled(t.sent);

    expect(runReviewTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'cloud-s1',
        engine: 'claude-code',
        model: 'opus',
        systemPrompt: 'REVIEWER SYSTEM',
        userPrompt: 'REVIEW PROMPT',
        reviewCorpus: 'CORPUS',
        tailReminder: 'TAIL',
        cwd: FOLDER,
      }),
    );
    // Not a chat turn of the session agent, and its engine and resume id are untouched.
    expect(t.deps.handleChat).not.toHaveBeenCalled();
    expect(t.deps.setSessionEngine).not.toHaveBeenCalled();
    expect(t.deps.setEngineSessionId).not.toHaveBeenCalled();
    expect(t.deps.setSystemPrompt).not.toHaveBeenCalled();
    expect(t.sessions.get('cloud-s1')!.engine_session_id).toBe('resume-123');

    const out = frames(t.sent);
    expect(out).toContainEqual({
      type: 'event',
      turnId: 'r1',
      sessionId: 'cloud-s1',
      event: { type: 'stream', sessionId: 'cloud-s1', content: 'Reading server/foo.ts' },
    });
    const reply = out.find(
      (f) => f.type === 'event' && (f.event as { type?: string }).type === 'review-reply',
    ) as { event: { text: string } } | undefined;
    expect(reply?.event.text).toContain('"file_path":"server/foo.ts"');
    expect(reply?.event.text).not.toContain(FOLDER);
    expect(out.at(-1)).toEqual({ type: 'turn-done', turnId: 'r1', sessionId: 'cloud-s1' });
  });

  it("resolves skill placeholders in the reviewer's prompt on this machine", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'review-skill-paths-'));
    try {
      const defaults = path.join(root, 'default-skills');
      fs.mkdirSync(path.join(defaults, 'demo', 'references'), { recursive: true });
      fs.writeFileSync(path.join(defaults, 'demo', 'references', 'a.md'), 'A');
      const runReviewTurn = vi.fn(async (_args: LocalReviewTurnArgs) => 'ok');
      const t = makeDeps({
        runReviewTurn,
        skillPaths: { defaultSkillsDir: defaults, cacheRoot: path.join(root, 'cache') },
      });
      createLocalRunnerHost(t.deps).handleMessage(
        inbound(
          reviewTurn({
            systemPrompt: [
              '### References',
              '- references/a.md — 1 bytes — `{{agent-hub-skill-root:default}}/demo/references/a.md`',
            ].join('\n'),
          }),
        ),
      );
      await settled(t.sent);
      expect(runReviewTurn.mock.calls[0]![0].systemPrompt).toContain(
        `\`${path.join(defaults, 'demo', 'references', 'a.md')}\``,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('reports a missing engine CLI as engine_unavailable', async () => {
    const t = makeDeps({
      runReviewTurn: vi.fn(async () => {
        throw new ReviewTurnError(
          'engine_unavailable',
          'The reviewer uses claude-code, which is not installed on this computer.',
        );
      }),
    });
    createLocalRunnerHost(t.deps).handleMessage(inbound(reviewTurn()));
    await settled(t.sent);
    expect(frames(t.sent).at(-1)).toMatchObject({
      type: 'turn-error',
      code: 'engine_unavailable',
      message: expect.stringContaining('claude-code'),
    });
  });

  it('checks the reviewer engine starts first, and fails once with a readable message and the usable engines', async () => {
    const warn = vi.fn();
    const runReviewTurn = vi.fn();
    const preflight: EnginePreflight = {
      check: vi.fn(async (engine: string) =>
        engine === 'codex-cli'
          ? { ok: false as const, kind: 'broken_install' as const, detail: CODEX_LAUNCHER_DUMP }
          : { ok: true as const },
      ),
      invalidate: vi.fn(),
      usable: vi.fn(async (engines: readonly string[]) => engines.filter((e) => e !== 'grok-cli')),
    };
    const t = makeDeps({
      runReviewTurn,
      enginePreflight: preflight,
      reviewEngines: ['claude-code', 'codex-cli', 'grok-cli'],
      isKnownEngine: () => true,
      logger: { warn },
    });
    createLocalRunnerHost(t.deps).handleMessage(inbound(reviewTurn({ engine: 'codex-cli' })));
    await settled(t.sent);
    expect(runReviewTurn).not.toHaveBeenCalled();
    const errors = frames(t.sent).filter((f) => f.type === 'turn-error');
    expect(errors).toHaveLength(1);
    const [err] = errors as unknown as Array<{
      message: string;
      engineFailure: Record<string, unknown>;
    }>;
    expect(err).toMatchObject({
      code: 'engine_unavailable',
      engineFailure: {
        engine: 'codex-cli',
        kind: 'broken_install',
        usableEngines: ['claude-code'],
      },
    });
    const ref = err.engineFailure.ref as string;
    expect(err.message).toBe(
      `Codex could not start on this computer. Its install looks incomplete. Reinstall the Codex CLI on this computer, or review with another engine. Details are in the desktop app log (ref ${ref}).`,
    );
    expect(err.message).not.toMatch(/spawnargs|\/opt\/|PATH|gpt-6-astra|node:internal/);
    // The full dump went to the desktop app's log under the same ref.
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`ref ${ref}`));
    expect(warn.mock.calls.flat().join('\n')).toContain('spawnargs');
  });

  it('re-checks after a run fails like a start failure, and reports the real class', async () => {
    let calls = 0;
    const preflight: EnginePreflight = {
      check: vi.fn(async () =>
        calls++ === 0
          ? { ok: true as const }
          : { ok: false as const, kind: 'not_signed_in' as const, detail: 'Not logged in' },
      ),
      invalidate: vi.fn(),
      usable: vi.fn(async () => ['claude-code']),
    };
    const t = makeDeps({
      enginePreflight: preflight,
      isKnownEngine: () => true,
      runReviewTurn: vi.fn(async () => {
        throw new ReviewTurnError('engine_unavailable', 'x', {
          kind: 'not_signed_in',
          detail: 'Not logged in',
        });
      }),
    });
    createLocalRunnerHost(t.deps).handleMessage(inbound(reviewTurn({ engine: 'codex-cli' })));
    await settled(t.sent);
    expect(preflight.invalidate).toHaveBeenCalledWith('codex-cli');
    expect(frames(t.sent).filter((f) => f.type === 'turn-error')).toEqual([
      expect.objectContaining({
        code: 'engine_unavailable',
        message: expect.stringMatching(/^Codex is not signed in on this computer\./),
        engineFailure: expect.objectContaining({ kind: 'not_signed_in' }),
      }),
    ]);
  });

  it('keeps a sign-in failure from the real run when the cheap check passes, and offers other engines', async () => {
    const warn = vi.fn();
    const preflight: EnginePreflight = {
      check: vi.fn(async () => ({ ok: true as const })),
      invalidate: vi.fn(),
      usable: vi.fn(async () => ['claude-code']),
    };
    const t = makeDeps({
      enginePreflight: preflight,
      reviewEngines: ['claude-code', 'codex-cli'],
      isKnownEngine: () => true,
      logger: { warn },
      runReviewTurn: vi.fn(async () => {
        throw new ReviewTurnError('engine_unavailable', 'x', {
          kind: 'not_signed_in',
          detail: '401 Unauthorized: invalid api key sk-raw',
        });
      }),
    });
    createLocalRunnerHost(t.deps).handleMessage(inbound(reviewTurn({ engine: 'codex-cli' })));
    await settled(t.sent);
    const errors = frames(t.sent).filter((f) => f.type === 'turn-error');
    expect(errors).toEqual([
      expect.objectContaining({
        code: 'engine_unavailable',
        message: expect.stringMatching(/^Codex is not signed in on this computer\./),
        engineFailure: expect.objectContaining({
          engine: 'codex-cli',
          kind: 'not_signed_in',
          usableEngines: ['claude-code'],
        }),
      }),
    ]);
    expect(JSON.stringify(errors)).not.toContain('sk-raw');
    expect(warn.mock.calls.flat().join('\n')).toContain('sk-raw');
  });

  it('reports an install-looking failure as an ordinary one when the engine starts fine', async () => {
    const warn = vi.fn();
    const preflight: EnginePreflight = {
      check: vi.fn(async () => ({ ok: true as const })),
      invalidate: vi.fn(),
      usable: vi.fn(async () => []),
    };
    const t = makeDeps({
      enginePreflight: preflight,
      isKnownEngine: () => true,
      logger: { warn },
      runReviewTurn: vi.fn(async () => {
        throw new ReviewTurnError('engine_unavailable', 'Codex could not start.', {
          kind: 'broken_install',
          detail: 'ENOENT: no such file or directory, open /Users/ryan/x',
        });
      }),
    });
    createLocalRunnerHost(t.deps).handleMessage(inbound(reviewTurn({ engine: 'codex-cli' })));
    await settled(t.sent);
    const [err] = frames(t.sent).filter((f) => f.type === 'turn-error') as unknown as Array<
      Record<string, unknown>
    >;
    expect(err).not.toHaveProperty('engineFailure');
    expect(err).toMatchObject({ code: 'failed' });
    // The run's own reason, one line and without the local path, not a reinstall hint.
    expect(err.message).toBe('ENOENT: no such file or directory, open a local file');
    expect(warn.mock.calls.flat().join('\n')).toContain('starts fine here');
  });

  it('never sends a raw dump to the Hub: a turn-error is cut to one plain line', async () => {
    const warn = vi.fn();
    const t = makeDeps({
      logger: { warn },
      runReviewTurn: vi.fn(async () => {
        throw new Error(CODEX_LAUNCHER_DUMP);
      }),
    });
    createLocalRunnerHost(t.deps).handleMessage(inbound(reviewTurn()));
    await settled(t.sent);
    const [err] = frames(t.sent).filter((f) => f.type === 'turn-error') as Array<{
      message: string;
    }>;
    expect(err.message).toBe('Error: spawn a local file ENOENT');
    expect(warn.mock.calls.flat().join('\n')).toContain('spawnargs');
  });

  it("checks the session agent's engine before a chat turn", async () => {
    const preflight: EnginePreflight = {
      check: vi.fn(async () => ({
        ok: false as const,
        kind: 'not_installed' as const,
        detail: 'spawn ENOENT',
      })),
      invalidate: vi.fn(),
      usable: vi.fn(async () => []),
    };
    const t = makeDeps({ enginePreflight: preflight });
    createLocalRunnerHost(t.deps).handleMessage(
      inbound(reviewTurn({ review: null, engine: 'codex', automation: null, access: null })),
    );
    await settled(t.sent);
    expect(t.deps.handleChat).not.toHaveBeenCalled();
    expect(preflight.usable).not.toHaveBeenCalled();
    expect(frames(t.sent).filter((f) => f.type === 'turn-error')).toEqual([
      expect.objectContaining({
        code: 'engine_unavailable',
        message: expect.stringContaining('or switch this session to another engine'),
      }),
    ]);
  });

  describe('session turns whose engine fails after the check passed', () => {
    function chatTurn(errorText: string, check: EnginePreflight['check']) {
      let tap: ((d: Record<string, unknown>) => void) | null = null;
      const preflight: EnginePreflight = {
        check: vi.fn(check),
        invalidate: vi.fn(),
        usable: vi.fn(async () => []),
      };
      const t = makeDeps({
        enginePreflight: preflight,
        idlePollMs: 1,
        idleChecks: 1,
        addBroadcastTap: (fn) => {
          tap = fn;
          return () => {
            tap = null;
          };
        },
        handleChat: vi.fn(async () => {
          tap?.({ type: 'error', sessionId: 'cloud-s1', messageId: 'e1', error: errorText });
        }),
      });
      createLocalRunnerHost(t.deps).handleMessage(
        inbound(reviewTurn({ review: null, engine: 'codex', automation: null, access: null })),
      );
      return { t, preflight };
    }

    it('turns a launcher failure into one engine message, never relaying the raw dump', async () => {
      let calls = 0;
      const { t, preflight } = chatTurn(CODEX_LAUNCHER_DUMP, async () =>
        calls++ === 0
          ? { ok: true as const }
          : { ok: false as const, kind: 'broken_install' as const, detail: CODEX_LAUNCHER_DUMP },
      );
      await settled(t.sent);
      expect(preflight.invalidate).toHaveBeenCalledWith('codex');
      const sent = frames(t.sent);
      expect(JSON.stringify(sent)).not.toMatch(/spawnargs|\/opt\/|gpt-6-astra/);
      expect(sent.filter((f) => f.type === 'event')).toEqual([]);
      expect(sent.filter((f) => f.type === 'turn-error')).toEqual([
        expect.objectContaining({
          code: 'engine_unavailable',
          message: expect.stringContaining('or switch this session to another engine'),
          engineFailure: expect.objectContaining({ engine: 'codex', kind: 'broken_install' }),
        }),
      ]);
      expect(sent.some((f) => f.type === 'turn-done')).toBe(false);
    });

    it('keeps a sign-in failure from the real run when the check still passes', async () => {
      const { t } = chatTurn('Error: 401 Unauthorized: invalid api key', async () => ({
        ok: true as const,
      }));
      await settled(t.sent);
      expect(frames(t.sent).filter((f) => f.type === 'turn-error')).toEqual([
        expect.objectContaining({
          code: 'engine_unavailable',
          engineFailure: expect.objectContaining({ kind: 'not_signed_in' }),
        }),
      ]);
    });

    it('passes an ordinary failure on as one plain line when the engine starts fine', async () => {
      const { t } = chatTurn(
        'ENOENT: no such file or directory, open /Users/ryan/code/agent-hub/x.ts\n    at foo (bar.js:1:1)',
        async () => ({ ok: true as const }),
      );
      await settled(t.sent);
      const sent = frames(t.sent);
      expect(sent.some((f) => f.type === 'turn-error')).toBe(false);
      expect(sent.find((f) => f.type === 'event')).toMatchObject({
        event: { type: 'error', error: 'ENOENT: no such file or directory, open agent-hub/x.ts' },
      });
      expect(sent.at(-1)).toMatchObject({ type: 'turn-done' });
    });
  });

  it('refuses a review of a session that never ran on this computer', async () => {
    const runReviewTurn = vi.fn();
    const t = makeDeps({ runReviewTurn });
    createLocalRunnerHost(t.deps).handleMessage(inbound(reviewTurn({ sessionId: 'unknown-s' })));
    await settled(t.sent);
    expect(runReviewTurn).not.toHaveBeenCalled();
    expect(t.deps.createSession).not.toHaveBeenCalled();
    expect(frames(t.sent).at(-1)).toMatchObject({ type: 'turn-error', code: 'invalid' });
  });

  it('cancel stops the reviewer CLI, not the session agent', async () => {
    let signal: AbortSignal | null = null;
    const runReviewTurn = vi.fn(
      (args: LocalReviewTurnArgs) =>
        new Promise<string>((_resolve, reject) => {
          signal = args.signal;
          args.signal.addEventListener('abort', () => reject(new Error('cancelled')));
        }),
    );
    const t = makeDeps({ runReviewTurn });
    const host = createLocalRunnerHost(t.deps);
    host.handleMessage(inbound(reviewTurn()));
    await vi.waitFor(() => expect(runReviewTurn).toHaveBeenCalled());
    host.handleMessage(inbound({ type: 'cancel', turnId: 'r1' }));
    await settled(t.sent);
    expect(signal!.aborted).toBe(true);
    expect(t.deps.handleCancel).not.toHaveBeenCalled();
    expect(frames(t.sent).at(-1)).toEqual({
      type: 'turn-done',
      turnId: 'r1',
      sessionId: 'cloud-s1',
      cancelled: true,
    });
  });

  it('refuses when this app has no review runner', async () => {
    const t = makeDeps();
    createLocalRunnerHost(t.deps).handleMessage(inbound(reviewTurn()));
    await settled(t.sent);
    expect(frames(t.sent).at(-1)).toMatchObject({ type: 'turn-error', code: 'invalid' });
  });
});

describe('review diffs on the machine', () => {
  const diffFrame = {
    type: 'review-diff',
    requestId: 'd1',
    sessionId: 'cloud-s1',
    remoteProjectId: 'cloud-proj',
    baseBranch: 'main',
  };

  async function answered(sent: HostOutboundMessage[]) {
    await vi.waitFor(() =>
      expect(sent.some((m) => m.frame.type === 'review-diff-result')).toBe(true),
    );
    return sent.find((m) => m.frame.type === 'review-diff-result')!.frame;
  }

  it('diffs the session worktree against the base branch', async () => {
    const collectReviewDiff = vi.fn(async () => diff);
    const t = makeDeps({ collectReviewDiff });
    createLocalRunnerHost(t.deps).handleMessage(inbound(diffFrame));
    expect(await answered(t.sent)).toEqual({
      type: 'review-diff-result',
      requestId: 'd1',
      sessionId: 'cloud-s1',
      ok: true,
      diff,
    });
    expect(collectReviewDiff).toHaveBeenCalledWith({ folder: FOLDER, baseBranch: 'main' });
  });

  it('passes the working-tree scope of an on-demand review through', async () => {
    const collectReviewDiff = vi.fn(async () => diff);
    const t = makeDeps({ collectReviewDiff });
    createLocalRunnerHost(t.deps).handleMessage(inbound({ ...diffFrame, scope: 'working_tree' }));
    expect(await answered(t.sent)).toMatchObject({ ok: true, diff });
    expect(collectReviewDiff).toHaveBeenCalledWith({
      folder: FOLDER,
      baseBranch: 'main',
      scope: 'working_tree',
    });
  });

  it('reports a failed fetch without naming local paths', async () => {
    const t = makeDeps({
      collectReviewDiff: vi.fn(async () => {
        throw new ReviewTurnError('fetch_failed', `Could not fetch main in ${FOLDER}.`);
      }),
    });
    createLocalRunnerHost(t.deps).handleMessage(inbound(diffFrame));
    const frame = await answered(t.sent);
    expect(frame).toMatchObject({ ok: false, code: 'fetch_failed' });
    expect((frame as { message: string }).message).not.toContain('/Users/ryan');
  });

  it('answers no_worktree for a session that never ran here', async () => {
    const t = makeDeps({ collectReviewDiff: vi.fn() });
    createLocalRunnerHost(t.deps).handleMessage(inbound({ ...diffFrame, sessionId: 'nope' }));
    expect(await answered(t.sent)).toMatchObject({ ok: false, code: 'no_worktree' });
  });
});

describe('review branch lists on the machine', () => {
  const listFrame = {
    type: 'review-branches',
    requestId: 'b1',
    sessionId: 'cloud-s1',
    remoteProjectId: 'cloud-proj',
    query: 'rel',
  };

  async function answered(sent: HostOutboundMessage[]) {
    await vi.waitFor(() =>
      expect(sent.some((m) => m.frame.type === 'review-branches-result')).toBe(true),
    );
    return sent.find((m) => m.frame.type === 'review-branches-result')!.frame;
  }

  it("lists the session folder's branches, names only", async () => {
    const branches = [{ name: 'release/2.3', local: false, remote: true, committedAt: 3 }];
    const listReviewBranches = vi.fn(async () => branches);
    const t = makeDeps({ listReviewBranches });
    createLocalRunnerHost(t.deps).handleMessage(inbound(listFrame));
    expect(await answered(t.sent)).toEqual({
      type: 'review-branches-result',
      requestId: 'b1',
      sessionId: 'cloud-s1',
      ok: true,
      branches,
    });
    expect(listReviewBranches).toHaveBeenCalledWith({ folder: FOLDER, query: 'rel' });
  });

  it('passes strictBase on a chosen base through to the diff', async () => {
    const collectReviewDiff = vi.fn(async () => diff);
    const t = makeDeps({ collectReviewDiff });
    createLocalRunnerHost(t.deps).handleMessage(
      inbound({
        type: 'review-diff',
        requestId: 'd2',
        sessionId: 'cloud-s1',
        remoteProjectId: 'cloud-proj',
        baseBranch: 'release/2.3',
        scope: 'working_tree',
        strictBase: true,
      }),
    );
    await vi.waitFor(() => expect(collectReviewDiff).toHaveBeenCalled());
    expect(collectReviewDiff).toHaveBeenCalledWith({
      folder: FOLDER,
      baseBranch: 'release/2.3',
      scope: 'working_tree',
      strictBase: true,
    });
  });

  it('says the app cannot list branches when it has no lister', async () => {
    const t = makeDeps({});
    createLocalRunnerHost(t.deps).handleMessage(inbound(listFrame));
    expect(await answered(t.sent)).toMatchObject({ ok: false, code: 'local_server_unavailable' });
  });
});

describe('Finalize git steps on the machine', () => {
  const gitFrame = {
    type: 'finalize-git',
    requestId: 'g1',
    sessionId: 'cloud-s1',
    remoteProjectId: 'cloud-proj',
    op: 'rebase',
    baseBranch: 'main',
    expectedBranch: 'feat/x',
  };

  async function answered(sent: HostOutboundMessage[]) {
    await vi.waitFor(() =>
      expect(sent.some((m) => m.frame.type === 'finalize-git-result')).toBe(true),
    );
    return sent.find((m) => m.frame.type === 'finalize-git-result')!.frame;
  }

  it('rebases the session worktree and answers with its state', async () => {
    const state = {
      branch: 'feat/x',
      headSha: 'c'.repeat(40),
      dirtyFiles: [],
      rebase: 'rebased' as const,
    };
    const finalizeGit = vi.fn(async () => state);
    const t = makeDeps({ finalizeGit });
    createLocalRunnerHost(t.deps).handleMessage(inbound(gitFrame));
    expect(await answered(t.sent)).toEqual({
      type: 'finalize-git-result',
      requestId: 'g1',
      sessionId: 'cloud-s1',
      ok: true,
      state,
    });
    expect(finalizeGit).toHaveBeenCalledWith({
      folder: FOLDER,
      op: 'rebase',
      baseBranch: 'main',
      expectedBranch: 'feat/x',
    });
  });

  it('forwards the changed-files request to the git step', async () => {
    const finalizeGit = vi.fn(async () => ({
      branch: 'feat/x',
      headSha: 'c'.repeat(40),
      dirtyFiles: [],
    }));
    const t = makeDeps({ finalizeGit });
    createLocalRunnerHost(t.deps).handleMessage(inbound({ ...gitFrame, changedFiles: true }));
    await answered(t.sent);
    expect(finalizeGit).toHaveBeenCalledWith(expect.objectContaining({ changedFiles: true }));
  });

  it('passes a refusal through with its code and the worktree state, without local paths', async () => {
    const state = { branch: 'feat/x', headSha: 'c'.repeat(40), dirtyFiles: ['a.ts'] };
    const t = makeDeps({
      finalizeGit: vi.fn(async () => {
        throw new LocalFinalizeGitError('dirty', `Uncommitted changes in ${FOLDER}.`, state);
      }),
    });
    createLocalRunnerHost(t.deps).handleMessage(inbound(gitFrame));
    const frame = await answered(t.sent);
    expect(frame).toMatchObject({ ok: false, code: 'dirty', state });
    expect((frame as { message: string }).message).not.toContain('/Users/ryan');
  });

  it('refuses when this app cannot run Finalize steps', async () => {
    const t = makeDeps({});
    createLocalRunnerHost(t.deps).handleMessage(inbound(gitFrame));
    expect(await answered(t.sent)).toMatchObject({ ok: false, code: 'local_server_unavailable' });
  });
});

describe('repoRelative', () => {
  it('strips the worktree prefix from paths', () => {
    expect(repoRelative(`see ${FOLDER}/a/b.ts and ${FOLDER}/c.ts`, FOLDER)).toBe(
      'see a/b.ts and c.ts',
    );
  });
});

describe('review turns: read counts for the Hub', () => {
  const replyOf = (sent: HostOutboundMessage[]) =>
    frames(sent).find(
      (f) => f.type === 'event' && (f.event as { type?: string }).type === 'review-reply',
    ) as { event: Record<string, unknown> } | undefined;

  it('sends the counts on review-reply when the Hub asked for them', async () => {
    const runReviewTurn = vi.fn(async (args: LocalReviewTurnArgs) => {
      expect(args.readStats).toBeDefined();
      args.readStats!.readAttempts = 2;
      args.readStats!.sandboxDenials = 2;
      return 'approved';
    });
    const t = makeDeps({ runReviewTurn });
    const host = createLocalRunnerHost(t.deps);
    host.handleMessage(
      inbound(
        reviewTurn({
          review: {
            userPrompt: 'REVIEW PROMPT',
            reviewCorpus: 'CORPUS',
            tailReminder: 'TAIL',
            reportReadStats: true,
          },
        }),
      ),
    );
    await settled(t.sent);
    expect(replyOf(t.sent)?.event.readStats).toEqual({
      readAttempts: 2,
      readSuccesses: 0,
      sandboxDenials: 2,
    });
  });

  it('sends no counts to a Hub that did not ask', async () => {
    const runReviewTurn = vi.fn(async (args: LocalReviewTurnArgs) => {
      expect(args.readStats).toBeUndefined();
      return 'approved';
    });
    const t = makeDeps({ runReviewTurn });
    const host = createLocalRunnerHost(t.deps);
    host.handleMessage(inbound(reviewTurn()));
    await settled(t.sent);
    expect(replyOf(t.sent)?.event).not.toHaveProperty('readStats');
  });
});

describe('review turns: spend for the Hub', () => {
  const eventsOf = (sent: HostOutboundMessage[]) =>
    frames(sent).flatMap((f) => (f.type === 'event' ? [f.event as Record<string, unknown>] : []));
  const asked = {
    userPrompt: 'REVIEW PROMPT',
    reviewCorpus: 'CORPUS',
    tailReminder: 'TAIL',
    reportSpend: true,
  };
  const figures = { costUsd: 0.42, inputTokens: 100, outputTokens: 50 };

  it('sends what the CLI reported on review-reply', async () => {
    const t = makeDeps({
      runReviewTurn: vi.fn(async (args: LocalReviewTurnArgs) => {
        args.spend!.results.push(figures);
        return 'approved';
      }),
    });
    createLocalRunnerHost(t.deps).handleMessage(inbound(reviewTurn({ review: asked })));
    await settled(t.sent);
    expect(eventsOf(t.sent)).toEqual([
      expect.objectContaining({
        type: 'review-reply',
        text: 'approved',
        spend: { threadId: null, results: [figures] },
      }),
    ]);
  });

  it('sends it before the error of a review that fails', async () => {
    const t = makeDeps({
      runReviewTurn: vi.fn(async (args: LocalReviewTurnArgs) => {
        args.spend!.results.push(figures);
        throw new Error('overloaded');
      }),
    });
    createLocalRunnerHost(t.deps).handleMessage(inbound(reviewTurn({ review: asked })));
    await settled(t.sent);
    expect(frames(t.sent).slice(-2)).toMatchObject([
      { type: 'event', event: { type: 'review-spend', spend: { results: [figures] } } },
      { type: 'turn-error', code: 'failed' },
    ]);
  });

  it('sends nothing when the CLI reported nothing or the Hub did not ask', async () => {
    const silent = makeDeps({ runReviewTurn: vi.fn(async () => 'approved') });
    createLocalRunnerHost(silent.deps).handleMessage(inbound(reviewTurn({ review: asked })));
    await settled(silent.sent);
    expect(eventsOf(silent.sent)[0]).not.toHaveProperty('spend');

    const runReviewTurn = vi.fn(async (_args: LocalReviewTurnArgs) => 'approved');
    const older = makeDeps({ runReviewTurn });
    createLocalRunnerHost(older.deps).handleMessage(inbound(reviewTurn()));
    await settled(older.sent);
    expect(runReviewTurn.mock.calls[0]![0].spend).toBeUndefined();
    expect(eventsOf(older.sent)[0]).not.toHaveProperty('spend');
  });
});

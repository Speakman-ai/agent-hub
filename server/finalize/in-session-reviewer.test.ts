/**
 * Tests for the in-session reviewer driver (`runReviewerTurn`).
 *
 * We stub the CLI spawn so the engine driver returns deterministic
 * assistant text, then assert:
 *
 *   - Reviewer agent is attached to the originating session via
 *     `addSessionAgent`.
 *   - The driver's user-prompt size is bounded by the diff inputs, NOT
 *     by the session transcript (`addMessage` lookups are NOT consulted).
 *   - The assistant message is persisted into the session with the
 *     reviewer agent identity stamped on it.
 *   - The tail `<agenthub:review-verdict>` block is parsed off and the
 *     visible chat content has the block stripped.
 *   - Missing / malformed tail throws — the dispatch helper turns this
 *     into a `review_failed` outcome rather than silently approving.
 *   - Cancel signal aborts the CLI cleanly.
 *
 * No real CLI binaries spawn — the global vitest setup guards against
 * them and we inject a `spawn` fake that drives stream-parser events
 * via a fake stdout.
 */
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { EventEmitter } from 'events';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { getDb, initDb } from '../db.js';
import {
  CURSOR_SPEND_ROW,
  SPEND_ROW_COLUMNS,
  cursorResultLine,
} from '../test/cursor-result-line.js';
import type { Readable } from 'stream';
import type { ChildProcess } from 'child_process';

// The reviewer spawn builds its env via `resolveSessionCliSpawnEnv`, which
// hard-fails when the reviewer session's owner has no per-account creds.
// These tests drive a fake spawn and assert prompt/verdict behaviour, not
// auth — stub the env builder to a bare object so it never hard-fails.
vi.mock('../cursor-create-chat.js', () => ({
  createCursorChatBounded: vi.fn(async () => 'cursor-chat-1'),
}));
vi.mock('../cursor-auth-warm.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../cursor-auth-warm.js')>()),
  warmCursorAuthForSpawn: vi.fn(async () => {}),
}));

vi.mock('../per-user-cli-spawn.js', () => ({
  resolveSessionCliSpawnEnv: vi.fn(() => ({})),
}));

// Codex models are gated by the account's models cache. Advertise the fixture
// models so model resolution doesn't depend on the host's ~/.codex.
const { readCodexModelsCacheForUser, FIXTURE_CODEX_CACHE } = vi.hoisted(() => {
  const FIXTURE_CODEX_CACHE = {
    clientVersion: '0.156.1',
    modelSlugs: new Set(['gpt-6-sol', 'gpt-6-luna']) as ReadonlySet<string>,
    path: '/tmp/models_cache.json',
  };
  return {
    FIXTURE_CODEX_CACHE,
    readCodexModelsCacheForUser: vi.fn<() => typeof FIXTURE_CODEX_CACHE | null>(
      () => FIXTURE_CODEX_CACHE,
    ),
  };
});
vi.mock('../codex-model-capability.js', async () => {
  const actual = await vi.importActual<typeof import('../codex-model-capability.js')>(
    '../codex-model-capability.js',
  );
  return { ...actual, readCodexModelsCacheForUser };
});
beforeEach(() => {
  readCodexModelsCacheForUser.mockReturnValue(FIXTURE_CODEX_CACHE);
});

import {
  runReviewerTurn,
  pickReviewerAgentId,
  composeReviewerSystemPrompt,
  restrictToSpawnableEngines,
  FINALIZE_REVIEWER_TURN_OVERRIDE,
  REVIEWER_GENERAL_FEEDBACK_ANCHOR,
  REVIEWER_NO_VERDICT_MAX_ATTEMPTS,
  REVIEWER_NO_VERDICT_RETRY_NUDGE,
} from './in-session-reviewer.js';
import { ReviewerInfraStallError } from './reviewer-infra-stall.js';
import { ReviewerModelUnavailableError } from './reviewer-provider-error.js';
import type { EngineAvailability, SupportedEngine } from '../engine-availability.js';
import { initOrgsDb } from '../orgs.js';
import { createUser } from '../users-store.js';
import { replaceUserPreferencesJson } from '../user-preferences-store.js';
import type {
  AppConfig,
  EnrichedAgent,
  KanbanCardRow,
  Project,
  SessionRow,
  Stmts,
} from '../types.js';

// Fixtures

const fakeCard: KanbanCardRow = {
  id: 'card-1',
  column_id: 'col-1',
  board_id: 'board-1',
  title: 'In-session review wiring',
  description: '',
  priority: 'medium',
  assignee: 'agent-1',
  labels: '',
  session_id: 'sess-1',
  github_issue_url: null,
  pr_url: null,
  position: 0,
  created_by: 'user-1',
  assign_model: null,
  assign_engine: null,
  epic_id: null,
  pr_base_branch: null,
  documented: 0,
} as unknown as KanbanCardRow;

const fakeProject: Project = {
  id: 'proj-1',
  name: 'agent-hub',
  agents: [
    { id: 'lead-1', name: 'Lead', engine: 'claude-code', role: 'lead' },
    { id: 'rev-1', name: 'Reviewer', engine: 'claude-code', role: 'reviewer' },
  ],
} as unknown as Project;

const fakeInputs = {
  baseSha: 'aaa1111',
  headSha: 'bbb2222',
  changedFiles: ['server/foo.ts'],
  unifiedDiff: 'diff --git a/server/foo.ts b/server/foo.ts\n+const x = 1;\n',
};

const fakeSession: SessionRow = {
  id: 'sess-1',
  agent_id: 'lead-1',
  worktree_path: '/tmp/wt',
  owner_user_id: 'user-1',
} as unknown as SessionRow;

function makeReviewer(): EnrichedAgent {
  return {
    id: 'rev-1',
    name: 'Reviewer',
    engine: 'claude-code',
    role: 'reviewer',
    color: '#abc',
    cwd: '/tmp/wt',
    projectId: 'proj-1',
    projectName: 'agent-hub',
  } as unknown as EnrichedAgent;
}

const fakeConfig: AppConfig = {
  port: 3051,
  defaultCwd: '/tmp',
  multiAgentTurnTimeoutMs: 60_000,
  defaultModel: 'claude-opus-4-8',
  engineValidModels: {
    'claude-code': ['claude-opus-4-8'],
    'codex-cli': ['gpt-6-sol'],
    'cursor-agent': ['composer-2.5'],
    'gemini-cli': ['gemini-2.5-pro'],
    'grok-cli': ['grok-4.6'],
  },
  engineDefaultModels: {
    'claude-code': 'claude-opus-4-8',
    'codex-cli': 'gpt-6-sol',
    'cursor-agent': 'composer-2.5',
    'gemini-cli': 'gemini-2.5-pro',
    'grok-cli': 'grok-4.6',
  },
  codexDangerBypass: true,
  codexProfile: null,
} as unknown as AppConfig;

// Stub CLI process

class FakeStdout extends EventEmitter {}

class FakeProc extends EventEmitter {
  stdout = new FakeStdout() as unknown as Readable;
  stderr = new FakeStdout() as unknown as Readable;
  stdin = null;
  pid = 1234;
  killed = false;
  // Just enough of ChildProcess for trackChild + killProcessGroup not to crash.
  kill(_signal?: string | number): boolean {
    this.killed = true;
    setImmediate(() => this.emit('close', 0));
    return true;
  }
}

/**
 * Build a spawn fake that pushes the given `assistantText` through the
 * Claude stream-json parser shape, then closes cleanly.
 */
function makeSpawnFake(assistantText: string): {
  spawnFn: typeof import('child_process').spawn;
  capturedArgs: Array<{ bin: string; args: string[] }>;
} {
  const captured: Array<{ bin: string; args: string[] }> = [];
  const spawnFn = ((bin: string, args: string[]) => {
    captured.push({ bin, args });
    const proc = new FakeProc();
    // The Claude stream-json parser expects newline-delimited JSON events
    // shaped like: { type: 'assistant', message: { content: [{ type: 'text', text: '...' }] } }
    setImmediate(() => {
      const payload = JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'text', text: assistantText }] },
      });
      proc.stdout.emit('data', Buffer.from(payload + '\n'));
      proc.stdout.emit(
        'data',
        Buffer.from(JSON.stringify({ type: 'result', is_error: false }) + '\n'),
      );
      proc.emit('close', 0);
    });
    return proc as unknown as ChildProcess;
  }) as unknown as typeof import('child_process').spawn;
  return { spawnFn, capturedArgs: captured };
}

function makeCodexSpawnFake(assistantText: string): {
  spawnFn: typeof import('child_process').spawn;
  capturedArgs: Array<{ bin: string; args: string[] }>;
} {
  const captured: Array<{ bin: string; args: string[] }> = [];
  const spawnFn = ((bin: string, args: string[]) => {
    captured.push({ bin, args });
    const proc = new FakeProc();
    setImmediate(() => {
      const payload = JSON.stringify({
        type: 'item.completed',
        item: { id: 'msg-1', type: 'agent_message', text: assistantText },
      });
      proc.stdout.emit('data', Buffer.from(payload + '\n'));
      proc.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'turn.completed' }) + '\n'));
      proc.emit('close', 0);
    });
    return proc as unknown as ChildProcess;
  }) as unknown as typeof import('child_process').spawn;
  return { spawnFn, capturedArgs: captured };
}

function makeGrokSpawnFake(assistantText: string): {
  spawnFn: typeof import('child_process').spawn;
  capturedArgs: Array<{ bin: string; args: string[] }>;
} {
  const captured: Array<{ bin: string; args: string[] }> = [];
  const spawnFn = ((bin: string, args: string[]) => {
    captured.push({ bin, args });
    const proc = new FakeProc();
    setImmediate(() => {
      const payload = JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'grok-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: assistantText },
          },
        },
      });
      proc.stdout.emit('data', Buffer.from(payload + '\n'));
      proc.emit('close', 0);
    });
    return proc as unknown as ChildProcess;
  }) as unknown as typeof import('child_process').spawn;
  return { spawnFn, capturedArgs: captured };
}

/**
 * Spawn fake that dispatches on the CLI binary path: the first entry whose
 * `bin` matches is used, so a test can make claude fail and codex succeed to
 * exercise the failover walk. Each behaviour is either an error string (close
 * non-zero with it on stderr and no assistant text → rejects) or the assistant
 * text to stream cleanly.
 */
function makeDispatchSpawnFake(
  behaviours: Array<{
    bin: string;
    fail?: string;
    /** An API error the way Claude Code reports it: as its reply and as a failed result. */
    apiError?: string;
    text?: string;
    codex?: boolean;
    grok?: boolean;
  }>,
): {
  spawnFn: typeof import('child_process').spawn;
  capturedArgs: Array<{ bin: string; args: string[] }>;
} {
  const captured: Array<{ bin: string; args: string[] }> = [];
  const spawnFn = ((bin: string, args: string[]) => {
    captured.push({ bin, args });
    const behaviour = behaviours.find((b) => b.bin === bin) ?? behaviours[behaviours.length - 1]!;
    const proc = new FakeProc();
    setImmediate(() => {
      if (behaviour.fail) {
        proc.stderr.emit('data', Buffer.from(behaviour.fail));
        proc.emit('close', 1);
        return;
      }
      if (behaviour.apiError) {
        const text = behaviour.apiError;
        for (const event of [
          { type: 'assistant', message: { content: [{ type: 'text', text }] } },
          { type: 'result', subtype: 'success', is_error: true, result: text },
        ]) {
          proc.stdout.emit('data', Buffer.from(JSON.stringify(event) + '\n'));
        }
        proc.emit('close', 1);
        return;
      }
      const text = behaviour.text ?? '';
      if (behaviour.codex) {
        proc.stdout.emit(
          'data',
          Buffer.from(
            JSON.stringify({
              type: 'item.completed',
              item: { id: 'msg-1', type: 'agent_message', text },
            }) + '\n',
          ),
        );
        proc.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'turn.completed' }) + '\n'));
      } else if (behaviour.grok) {
        proc.stdout.emit(
          'data',
          Buffer.from(
            JSON.stringify({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: 'grok-1',
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text },
                },
              },
            }) + '\n',
          ),
        );
      } else {
        proc.stdout.emit(
          'data',
          Buffer.from(
            JSON.stringify({
              type: 'assistant',
              message: { content: [{ type: 'text', text }] },
            }) + '\n',
          ),
        );
        proc.stdout.emit(
          'data',
          Buffer.from(JSON.stringify({ type: 'result', is_error: false }) + '\n'),
        );
      }
      proc.emit('close', 0);
    });
    return proc as unknown as ChildProcess;
  }) as unknown as typeof import('child_process').spawn;
  return { spawnFn, capturedArgs: captured };
}

/** Full availability map with the named engines authenticated. */
function availabilityWith(
  authenticated: SupportedEngine[],
): Record<SupportedEngine, EngineAvailability> {
  const all: SupportedEngine[] = [
    'claude-code',
    'cursor-agent',
    'codex-cli',
    'gemini-cli',
    'grok-cli',
  ];
  const auth = new Set(authenticated);
  return Object.fromEntries(
    all.map((e) => [
      e,
      auth.has(e)
        ? { engine: e, available: true }
        : { engine: e, available: false, reason: 'no-credentials', detail: 'no creds' },
    ]),
  ) as Record<SupportedEngine, EngineAvailability>;
}

// Common deps factory

function makeDeps(
  spawnFn: typeof import('child_process').spawn,
  overrides: Record<string, unknown> = {},
) {
  const messages: Array<{
    id: string;
    sessionId: string;
    role: string;
    content: string;
    agentId: string | null;
  }> = [];
  const attached: Array<{
    participantId: string;
    sessionId: string;
    agentId: string;
    model: string | null;
  }> = [];
  const removed: Array<{ sessionId: string; participantId: string }> = [];
  return {
    deps: {
      stmts: {
        addSessionAgent: {
          run: vi.fn(
            (participantId: string, sessionId: string, agentId: string, model: string | null) => {
              attached.push({ participantId, sessionId, agentId, model });
            },
          ),
        },
        removeSessionAgent: {
          run: vi.fn((sessionId: string, participantId: string) => {
            removed.push({ sessionId, participantId });
          }),
        },
        getSessionAgents: {
          all: vi.fn(() => {
            const removedIds = new Set(removed.map((r) => r.participantId));
            return attached
              .filter((a) => !removedIds.has(a.participantId))
              .map((a, i) => ({
                id: a.participantId,
                session_id: a.sessionId,
                agent_id: a.agentId,
                model: a.model,
                position: i,
                added_at: 't',
              }));
          }),
        },
        addMessage: {
          run: vi.fn(
            (id: string, sessionId: string, role: string, content: string, ...rest: unknown[]) => {
              // addMessage param order:
              //   id, sessionId, role, content, engine, model,
              //   <r0> null, <r1> null, <r2> agent_id, <r3> agent_name, <r4> agent_color
              // (rest[0]=engine after destructure shift, so agent_id at rest[4])
              messages.push({
                id,
                sessionId,
                role,
                content,
                agentId: (rest[4] as string | null) ?? null,
              });
            },
          ),
        },
        touchSession: { run: vi.fn() },
        getSession: { get: vi.fn().mockReturnValue({ ...fakeSession }) },
      } as never,
      broadcast: vi.fn(),
      getEnrichedAgent: vi.fn().mockReturnValue(makeReviewer()),
      findAgent: vi.fn().mockReturnValue({ project: fakeProject, agent: makeReviewer() }),
      buildEnrichedPrompt: vi.fn().mockReturnValue('REVIEWER-ENRICHED-PROMPT'),
      getClaudeBin: () => '/fake/claude',
      getCursorBin: () => '/fake/cursor',
      getGeminiBin: () => '/fake/gemini',
      getCodexBin: () => '/fake/codex',
      getGrokBin: () => '/fake/grok',
      getConfig: () => fakeConfig,
      spawn: spawnFn,
      timeoutMs: 5_000,
      now: () => 1_700_000_000_000,
      newId: () => 'msg-1',
      log: vi.fn(),
      readAccess: { check: async () => ({ mode: 'sandbox' as const, file: 'package.json' }) },
      ...overrides,
    },
    messages,
    attached,
    removed,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

// Unit tests for pure helpers

describe('pickReviewerAgentId', () => {
  it('returns the first reviewer-role agent id', () => {
    expect(pickReviewerAgentId(fakeProject)).toBe('rev-1');
  });

  it('returns null when no reviewer role exists', () => {
    const p = {
      ...fakeProject,
      agents: [{ id: 'lead-1', name: 'Lead', engine: 'claude-code', role: 'lead' }],
    } as Project;
    expect(pickReviewerAgentId(p)).toBeNull();
  });

  it('returns null when agents array is empty or missing', () => {
    expect(pickReviewerAgentId({ id: 'p', agents: [] } as unknown as Project)).toBeNull();
    expect(pickReviewerAgentId({ id: 'p' } as unknown as Project)).toBeNull();
  });
});

describe('composeReviewerSystemPrompt', () => {
  it('wraps the standing prompt with a no-PR-yet override so a stale seed cannot abort', () => {
    const out = composeReviewerSystemPrompt('BASE', fakeProject, fakeCard);
    expect(out).toContain('BASE');
    expect(out).toContain('In-session Reviewer');
    expect(out).toContain('Do NOT edit files');
    expect(out).toContain('no PR exists yet');
    expect(out).toContain('agenthub:review-verdict');
    expect(out).toContain('access failure');
    expect(out).toContain('still end the turn with the verdict block');
    expect(out.startsWith(FINALIZE_REVIEWER_TURN_OVERRIDE)).toBe(true);
    expect(out.indexOf(FINALIZE_REVIEWER_TURN_OVERRIDE)).toBeLessThan(out.indexOf('BASE'));
    expect(out.indexOf('BASE')).toBeLessThan(out.indexOf('In-session Reviewer'));
  });

  it('includes the card title and project name', () => {
    const out = composeReviewerSystemPrompt('B', fakeProject, fakeCard);
    expect(out).toContain('agent-hub');
    expect(out).toContain('In-session review wiring');
  });

  it('tells the model not to stop when the standing prompt still says fetch-a-PR-or-abort', () => {
    const stale =
      'Identify the PR you are reviewing from the prompt context. If you cannot load the PR diff, stop.';
    const out = composeReviewerSystemPrompt(stale, fakeProject, fakeCard);
    expect(out.indexOf('Do **not** stop, refuse, or ask for a PR URL')).toBeLessThan(
      out.indexOf('If you cannot load the PR diff, stop'),
    );
  });
});

// Driver behavior

/**
 * Claude-shaped spawn fake that behaves differently on each successive spawn
 * call, cycling through `steps` (the last entry repeats once exhausted). A
 * string streams that assistant text and closes clean; a `{ fail }` entry
 * writes to stderr and closes non-zero (so `runOneTurn` rejects — an engine
 * error). Used to exercise the no-verdict retry: turn 1 omits the block, turn
 * 2 supplies it (or fails).
 */
function makeSequenceSpawnFake(steps: Array<string | { fail: string }>): {
  spawnFn: typeof import('child_process').spawn;
  capturedArgs: Array<{ bin: string; args: string[] }>;
} {
  const captured: Array<{ bin: string; args: string[] }> = [];
  let call = 0;
  const spawnFn = ((bin: string, args: string[]) => {
    captured.push({ bin, args });
    const step = steps[Math.min(call, steps.length - 1)] ?? '';
    call++;
    const proc = new FakeProc();
    setImmediate(() => {
      if (typeof step === 'object') {
        proc.stderr.emit('data', Buffer.from(step.fail));
        proc.emit('close', 1);
        return;
      }
      proc.stdout.emit(
        'data',
        Buffer.from(
          JSON.stringify({
            type: 'assistant',
            message: { content: [{ type: 'text', text: step }] },
          }) + '\n',
        ),
      );
      proc.stdout.emit(
        'data',
        Buffer.from(JSON.stringify({ type: 'result', is_error: false }) + '\n'),
      );
      proc.emit('close', 0);
    });
    return proc as unknown as ChildProcess;
  }) as unknown as typeof import('child_process').spawn;
  return { spawnFn, capturedArgs: captured };
}

describe('runReviewerTurn — no-verdict retry', () => {
  const VALID_TAIL = `Looks fine.

<agenthub:review-verdict>
{"verdict":"approved","threads":[]}
</agenthub:review-verdict>`;

  it('re-runs the reviewer with a corrective nudge when the first turn omits the verdict block, then succeeds', async () => {
    // Turn 1: prose only, NO verdict block (the compliance miss that used to
    // terminate the whole Finalize run as review_failed). Turn 2: valid block.
    const { spawnFn, capturedArgs } = makeSequenceSpawnFake([
      'I reviewed the diff and it looks reasonable overall.',
      VALID_TAIL,
    ]);
    const { deps } = makeDeps(spawnFn);

    const result = await runReviewerTurn(deps, {
      runId: 'run-noverdict-1',
      worktreePath: '/tmp/wt',
      card: fakeCard,
      project: fakeProject,
      inputs: fakeInputs,
      sessionId: 'sess-1',
    });

    // Recovered instead of throwing → the run keeps going past review.
    expect(result.verdict).toBe('approved');
    // Exactly two spawns: the original turn + one no-verdict retry.
    expect(capturedArgs).toHaveLength(2);
    // The retry carried the corrective nudge in the `-p` prompt argv element.
    const retryPrompt = capturedArgs[1]?.args.join('\n') ?? '';
    expect(retryPrompt).toContain(REVIEWER_NO_VERDICT_RETRY_NUDGE);
    // ...and it carried the previous (verdict-less) draft as reference data, so
    // the fresh spawn is not asked to reconstruct findings from nothing.
    expect(retryPrompt).toContain('BEGIN YOUR PREVIOUS DRAFT');
    expect(retryPrompt).toContain('I reviewed the diff and it looks reasonable overall.');
    // The original turn did NOT carry the nudge.
    const firstPrompt = capturedArgs[0]?.args.join('\n') ?? '';
    expect(firstPrompt).not.toContain(REVIEWER_NO_VERDICT_RETRY_NUDGE);
  });

  it('routes an engine failure on the retry through infra-stall classification, not a swallowed review_failed', async () => {
    // Turn 1: prose only (no verdict block) → succeeds, triggers the retry.
    // Turn 2 (the retry): the engine dies on a usage-limit error. That must NOT
    // be swallowed into a missing-verdict review_failed — it is an infra cause
    // that has to surface as a ReviewerInfraStallError (→ review_stalled).
    const { spawnFn, capturedArgs } = makeSequenceSpawnFake([
      'I reviewed the diff and it looks reasonable overall.',
      { fail: 'Claude AI usage limit reached' },
    ]);
    const { deps } = makeDeps(spawnFn);

    await expect(
      runReviewerTurn(deps, {
        runId: 'run-noverdict-3',
        worktreePath: '/tmp/wt',
        card: fakeCard,
        project: fakeProject,
        inputs: fakeInputs,
        sessionId: 'sess-1',
      }),
    ).rejects.toBeInstanceOf(ReviewerInfraStallError);

    // Exactly the original turn + one retry (the retry error stops the loop).
    expect(capturedArgs).toHaveLength(2);
  });

  it('throws review_failed only after exhausting the retry budget when every turn omits the verdict', async () => {
    // Every turn is prose-only — no attempt ever emits a verdict block.
    const { spawnFn, capturedArgs } = makeSequenceSpawnFake(['No verdict block here, just prose.']);
    const { deps } = makeDeps(spawnFn);

    await expect(
      runReviewerTurn(deps, {
        runId: 'run-noverdict-2',
        worktreePath: '/tmp/wt',
        card: fakeCard,
        project: fakeProject,
        inputs: fakeInputs,
        sessionId: 'sess-1',
      }),
    ).rejects.toThrow(/without a parseable review verdict/);

    // The initial turn plus (MAX - 1) retries all ran before giving up.
    expect(capturedArgs).toHaveLength(REVIEWER_NO_VERDICT_MAX_ATTEMPTS);
  });
});

describe('runReviewerTurn — happy path (approved)', () => {
  it('attaches reviewer, persists chat message, parses tail block', async () => {
    const assistantText = `Looks fine.

<agenthub:review-verdict>
{"verdict":"approved","threads":[]}
</agenthub:review-verdict>`;
    const { spawnFn } = makeSpawnFake(assistantText);
    const { deps, messages, attached } = makeDeps(spawnFn);

    const result = await runReviewerTurn(deps, {
      runId: 'run-1',
      worktreePath: '/tmp/wt',
      card: fakeCard,
      project: fakeProject,
      inputs: fakeInputs,
      sessionId: 'sess-1',
    });
    expect(
      getDb()
        .prepare('SELECT project_id, agent_id, engine FROM model_spend_turns WHERE session_id = ?')
        .all(fakeSession.id),
    ).toContainEqual({ project_id: fakeProject.id, agent_id: 'rev-1', engine: 'claude-code' });

    expect(result.verdict).toBe('approved');
    expect(result.threads).toEqual([]);
    // Attach
    expect(attached).toHaveLength(1);
    expect(attached[0]).toMatchObject({ sessionId: 'sess-1', agentId: 'rev-1', model: null });
    // Persist with the structured tail STRIPPED so the chat view stays clean
    expect(messages).toHaveLength(1);
    expect(messages[0]?.content).toBe('Looks fine.');
    expect(messages[0]?.agentId).toBe('rev-1');
  });

  it('books the tokens of a review that ran on Cursor', async () => {
    const worktreePath = mkdtempSync(path.join(tmpdir(), 'cursor-review-'));
    onTestFinished(() => rmSync(worktreePath, { recursive: true, force: true }));
    const reply =
      'Looks fine.\n\n<agenthub:review-verdict>\n{"verdict":"approved","threads":[]}\n</agenthub:review-verdict>';
    const spawnFn = (() => {
      const proc = new FakeProc();
      setImmediate(() => {
        proc.stdout.emit('data', Buffer.from(`${cursorResultLine(reply)}\n`));
        proc.emit('close', 0);
      });
      return proc as unknown as ChildProcess;
    }) as unknown as typeof import('child_process').spawn;
    const { deps } = makeDeps(spawnFn, {
      getEnrichedAgent: vi
        .fn()
        .mockReturnValue({ ...makeReviewer(), engine: 'cursor-agent', model: 'composer-2.5' }),
    });
    vi.mocked((deps.stmts as Stmts).getSession.get).mockReturnValue({
      ...fakeSession,
      worktree_path: worktreePath,
    });
    const result = await runReviewerTurn(deps, {
      runId: 'run-cursor-spend',
      worktreePath,
      card: fakeCard,
      project: {
        ...fakeProject,
        agents: [
          { ...fakeProject.agents[0] },
          { ...fakeProject.agents[1], engine: 'cursor-agent' },
        ],
      },
      inputs: fakeInputs,
      sessionId: 'sess-1',
    });
    expect(result.verdict).toBe('approved');
    expect(
      getDb()
        .prepare(
          `SELECT ${SPEND_ROW_COLUMNS} FROM model_spend_turns
            WHERE session_id = ? AND engine = 'cursor-agent' AND input_tokens IS NOT NULL`,
        )
        .all(fakeSession.id),
    ).toEqual([CURSOR_SPEND_ROW]);
  });

  it('books a review in the organization it began in', async () => {
    const own = getDb();
    const elsewhere = mkdtempSync(path.join(tmpdir(), 'review-org-'));
    const reply =
      'Looks fine.\n\n<agenthub:review-verdict>\n{"verdict":"approved","threads":[]}\n</agenthub:review-verdict>';
    const { spawnFn } = makeSpawnFake(reply);
    const { deps } = makeDeps(spawnFn, {
      buildEnrichedPrompt: vi.fn(async () => {
        initDb(elsewhere);
        return '';
      }),
    });
    const booked = () =>
      getDb().prepare('SELECT 1 FROM model_spend_turns WHERE session_id = ?').all(fakeSession.id)
        .length;
    const before = booked();
    try {
      await runReviewerTurn(deps, {
        ...{ runId: 'run-org', worktreePath: '/tmp/wt', card: fakeCard, project: fakeProject },
        ...{ inputs: fakeInputs, sessionId: 'sess-1' },
      });
      expect(booked()).toBe(0);
    } finally {
      initDb(path.dirname(own.name));
    }
    expect(booked()).toBe(before + 1);
  });

  it('spawns grok-cli when the reviewer agent is configured for grok', async () => {
    const assistantText = `Looks fine.

<agenthub:review-verdict>
{"verdict":"approved","threads":[]}
</agenthub:review-verdict>`;
    const { spawnFn, capturedArgs } = makeGrokSpawnFake(assistantText);
    const grokReviewer = { ...makeReviewer(), engine: 'grok-cli', model: 'grok-4.6' };
    const { deps } = makeDeps(spawnFn, {
      getEnrichedAgent: vi.fn().mockReturnValue(grokReviewer),
    });

    const result = await runReviewerTurn(deps, {
      runId: 'run-grok',
      worktreePath: '/tmp/wt',
      card: fakeCard,
      project: {
        ...fakeProject,
        agents: [{ ...fakeProject.agents[0] }, { ...fakeProject.agents[1], engine: 'grok-cli' }],
      },
      inputs: fakeInputs,
      sessionId: 'sess-1',
    });

    expect(result.verdict).toBe('approved');
    expect(capturedArgs.map((c) => c.bin)).toEqual(['/fake/grok']);
    expect(capturedArgs[0]?.args).toContain('streaming-json');
    expect(capturedArgs[0]?.args).toContain('grok-4.6');
    // Reviewer turns are read-only but need tool access to read worktree files
    // the inline diff omitted; without --always-approve grok stalls on approval
    // and ends with no verdict (the reported "not finalizing with grok" bug).
    expect(capturedArgs[0]?.args).toContain('--always-approve');
    // The verdict/read-worktree contract is pinned at the prompt tail so the
    // argv cap can never drop it.
    expect(capturedArgs[0]?.args[1]).toContain('REMINDER — Finalize local-diff review');
    const frames = (deps.broadcast as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]);
    expect(frames).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'thinking',
          engine: 'grok-cli',
          model: 'grok-4.6',
          agentId: grokReviewer.id,
          agentName: grokReviewer.name,
        }),
        expect.objectContaining({
          type: 'stream',
          engine: 'grok-cli',
          model: 'grok-4.6',
          agentId: grokReviewer.id,
        }),
      ]),
    );
  });

  it('reviews a Hub run with the engine picked by Review with another engine', async () => {
    const assistantText = `Looks fine.

<agenthub:review-verdict>
{"verdict":"approved","threads":[]}
</agenthub:review-verdict>`;
    const { spawnFn, capturedArgs } = makeGrokSpawnFake(assistantText);
    // The reviewer agent is configured for Claude; the pick replaces it for this review.
    const { deps } = makeDeps(spawnFn);

    const result = await runReviewerTurn(deps, {
      runId: 'run-picked-engine',
      worktreePath: '/tmp/wt',
      card: fakeCard,
      project: fakeProject,
      inputs: fakeInputs,
      sessionId: 'sess-1',
      reviewerEngine: { engine: 'grok-cli', remember: false },
    });

    expect(result.verdict).toBe('approved');
    expect(capturedArgs.map((c) => c.bin)).toEqual(['/fake/grok']);
    expect(result.reviewedBy).toMatchObject({ engine: 'grok-cli', fallback: false });
  });

  it('lets Codex pick its own model when the account has no models cache', async () => {
    readCodexModelsCacheForUser.mockReturnValue(null);
    const assistantText = `Looks fine.

<agenthub:review-verdict>
{"verdict":"approved","threads":[]}
</agenthub:review-verdict>`;
    const { spawnFn, capturedArgs } = makeCodexSpawnFake(assistantText);
    const { deps } = makeDeps(spawnFn, {
      getEnrichedAgent: vi.fn().mockReturnValue({ ...makeReviewer(), engine: 'codex-cli' }),
    });

    const result = await runReviewerTurn(deps, {
      runId: 'run-codex-no-cache',
      worktreePath: '/tmp/wt',
      card: fakeCard,
      project: fakeProject,
      inputs: fakeInputs,
      sessionId: 'sess-1',
    });

    expect(result.verdict).toBe('approved');
    expect(capturedArgs[0]?.bin).toBe('/fake/codex');
    expect(capturedArgs[0]?.args).not.toContain('--model');
    expect(capturedArgs[0]?.args).not.toContain('codex-default');
    expect(result.reviewedBy).toEqual({
      engine: 'codex-cli',
      model: 'codex-default',
      fallback: false,
    });
  });

  it('uses the configured reviewer engine instead of a stale per-user engine override', async () => {
    const ownerId = 'codex-review-owner';
    initOrgsDb();
    createUser({ id: ownerId, username: 'codex-review-owner', passwordHash: 'x' });
    replaceUserPreferencesJson(ownerId, {
      // Reviewer agents are no longer editable in personal Agents settings,
      // but this legacy value can remain in preferences from older releases.
      agentEngineOverrides: { 'rev-1': { engine: 'claude-code' } },
    });

    const assistantText = `Looks fine.

<agenthub:review-verdict>
{"verdict":"approved","threads":[]}
</agenthub:review-verdict>`;
    const { spawnFn, capturedArgs } = makeCodexSpawnFake(assistantText);
    const { deps } = makeDeps(spawnFn, {
      getEnrichedAgent: vi.fn().mockReturnValue({
        ...makeReviewer(),
        engine: 'codex-cli',
      }),
    });
    const getSession = (
      deps as unknown as { stmts: { getSession: { get: ReturnType<typeof vi.fn> } } }
    ).stmts.getSession.get;
    getSession.mockReturnValue({ ...fakeSession, owner_user_id: ownerId });

    const result = await runReviewerTurn(deps, {
      runId: 'run-codex-reviewer',
      worktreePath: '/tmp/wt',
      card: fakeCard,
      project: fakeProject,
      inputs: fakeInputs,
      sessionId: 'sess-1',
    });

    expect(result.verdict).toBe('approved');
    expect(capturedArgs).toHaveLength(1);
    expect(capturedArgs[0]?.bin).toBe('/fake/codex');
    expect(capturedArgs[0]?.args).toContain('exec');
    expect(capturedArgs[0]?.args).toContain('--model');
    expect(capturedArgs[0]?.args).toContain('gpt-6-sol');
  });

  it('accepts bare trailing fenced JSON when agenthub tags are omitted', async () => {
    const assistantText = `The change is clean overall.

\`\`\`json
{"verdict":"approved","threads":[{"file_path":"server/foo.ts","line_start":1,"line_end":2,"body":"**[3/10]** nit"}]}
\`\`\``;
    const { spawnFn } = makeSpawnFake(assistantText);
    const { deps, messages } = makeDeps(spawnFn);

    const result = await runReviewerTurn(deps, {
      runId: 'run-bare',
      worktreePath: '/tmp/wt',
      card: fakeCard,
      project: fakeProject,
      inputs: fakeInputs,
      sessionId: 'sess-1',
    });

    expect(result.verdict).toBe('approved');
    expect(result.threads).toHaveLength(1);
    expect(messages[0]?.content).toBe('The change is clean overall.');
  });

  it('accepts raw JSON-only verdicts without persisting the machine payload', async () => {
    const assistantText = JSON.stringify({
      verdict: 'changes_requested',
      threads: [
        {
          file_path: 'server/foo.ts',
          line_start: 10,
          line_end: 12,
          body: '**[7/10]** Real issue.',
        },
        {
          file_path: 'server/bar.ts',
          line_start: 3,
          line_end: 3,
          body: '**[5/10]** Another issue.',
        },
      ],
    });
    const { spawnFn } = makeSpawnFake(assistantText);
    const { deps, messages } = makeDeps(spawnFn);

    const result = await runReviewerTurn(deps, {
      runId: 'run-json-only',
      worktreePath: '/tmp/wt',
      card: fakeCard,
      project: fakeProject,
      inputs: fakeInputs,
      sessionId: 'sess-1',
    });

    expect(result.verdict).toBe('changes_requested');
    expect(result.threads).toHaveLength(2);
    expect(messages[0]?.content).toBe('Review verdict: changes_requested (2 findings).');
  });
});

describe('runReviewerTurn — changes_requested with threads', () => {
  it('returns verdict + threads from the tail block', async () => {
    const assistantText = `Found a race on config.bin.

<agenthub:review-verdict>
{
  "verdict":"changes_requested",
  "threads":[
    {"file_path":"server/foo.ts","line_start":42,"line_end":45,"body":"**[6/10]** Race on config.bin."}
  ]
}
</agenthub:review-verdict>`;
    const { spawnFn } = makeSpawnFake(assistantText);
    const { deps } = makeDeps(spawnFn);

    const result = await runReviewerTurn(deps, {
      runId: 'run-2',
      worktreePath: '/tmp/wt',
      card: fakeCard,
      project: fakeProject,
      inputs: fakeInputs,
      sessionId: 'sess-1',
    });

    expect(result.verdict).toBe('changes_requested');
    expect(result.threads).toHaveLength(1);
    expect(result.threads[0]?.file_path).toBe('server/foo.ts');
    expect(result.threads[0]?.body).toContain('Race on config.bin');
  });
});

describe('runReviewerTurn — test selection fields', () => {
  async function run(payload: string) {
    const { spawnFn } = makeSpawnFake(
      `Looks good.\n\n<agenthub:review-verdict>\n${payload}\n</agenthub:review-verdict>`,
    );
    const { deps } = makeDeps(spawnFn);
    return runReviewerTurn(deps, {
      runId: 'run-sel',
      worktreePath: '/tmp/wt',
      card: fakeCard,
      project: fakeProject,
      inputs: fakeInputs,
      sessionId: 'sess-1',
    });
  }

  it('returns reviewer-added tests and jobs from the verdict block', async () => {
    const result = await run(
      JSON.stringify({
        verdict: 'approved',
        threads: [],
        tests: [{ file: 'client/src/a.test.ts', reason: 'shape change' }],
        jobs: [{ job: 'e2e', reason: 'route contract' }],
      }),
    );
    expect(result.verdict).toBe('approved');
    expect(result.selection).toEqual({
      kind: 'additions',
      tests: [{ file: 'client/src/a.test.ts', reason: 'shape change' }],
      jobs: [{ job: 'e2e', reason: 'route contract' }],
    });
  });

  it('turns a malformed selection field into a forced full run without failing the verdict', async () => {
    const result = await run(JSON.stringify({ verdict: 'approved', jobs: 'e2e' }));
    expect(result.verdict).toBe('approved');
    expect(result.selection).toEqual({
      kind: 'full',
      reason: 'reviewer selection block is malformed: "jobs" must be an array',
    });
  });
});

describe('runReviewerTurn — changes_requested with no anchored findings', () => {
  it('recovers the reviewer prose as a file-level finding so the round is not empty', async () => {
    const assistantText = `This change ships scaffolding but never wires it up — the new helper has no caller, so the acceptance criterion is unmet.

<agenthub:review-verdict>
{"verdict":"changes_requested","threads":[]}
</agenthub:review-verdict>`;
    const { spawnFn } = makeSpawnFake(assistantText);
    const { deps, messages } = makeDeps(spawnFn);

    const result = await runReviewerTurn(deps, {
      runId: 'run-empty-threads',
      worktreePath: '/tmp/wt',
      card: fakeCard,
      project: fakeProject,
      inputs: fakeInputs,
      sessionId: 'sess-1',
    });

    expect(result.verdict).toBe('changes_requested');
    expect(result.threads).toHaveLength(1);
    expect(result.threads[0]?.file_path).toBe(REVIEWER_GENERAL_FEEDBACK_ANCHOR);
    expect(result.threads[0]?.line_start).toBeNull();
    expect(result.threads[0]?.body).toContain('has no caller');
    // The prose still persists as the reviewer's chat message.
    expect(messages[0]?.content).toContain('has no caller');
  });

  it('throws when changes_requested has neither findings nor prose to recover', async () => {
    const assistantText = `<agenthub:review-verdict>{"verdict":"changes_requested","threads":[]}</agenthub:review-verdict>`;
    const { spawnFn } = makeSpawnFake(assistantText);
    const { deps } = makeDeps(spawnFn);

    await expect(
      runReviewerTurn(deps, {
        runId: 'run-empty-both',
        worktreePath: '/tmp/wt',
        card: fakeCard,
        project: fakeProject,
        inputs: fakeInputs,
        sessionId: 'sess-1',
      }),
    ).rejects.toThrow(/no findings and no prose/);
  });

  it('leaves an approved verdict with empty threads untouched', async () => {
    const assistantText = `Looks good.

<agenthub:review-verdict>{"verdict":"approved","threads":[]}</agenthub:review-verdict>`;
    const { spawnFn } = makeSpawnFake(assistantText);
    const { deps } = makeDeps(spawnFn);

    const result = await runReviewerTurn(deps, {
      runId: 'run-approved-empty',
      worktreePath: '/tmp/wt',
      card: fakeCard,
      project: fakeProject,
      inputs: fakeInputs,
      sessionId: 'sess-1',
    });

    expect(result.verdict).toBe('approved');
    expect(result.threads).toHaveLength(0);
  });
});

describe('runReviewerTurn — review-environment findings are rewritten', () => {
  it('coerces an access-failure-only changes_requested verdict to approved', async () => {
    const assistantText = `Review incomplete: local reads failed because the sandbox could not create a namespace; the host terminal returned no file contents. I could not inspect the 18 omitted files. No code defect is asserted from inaccessible files.

<agenthub:review-verdict>
{
  "verdict":"changes_requested",
  "threads":[
    {"file_path":"General review feedback","line_start":null,"line_end":null,"body":"Review incomplete: local reads failed (bwrap). Acceptance criteria remain unverified. I cannot certify this as mergeable. No code defect is asserted from inaccessible files."}
  ]
}
</agenthub:review-verdict>`;
    const { spawnFn } = makeSpawnFake(assistantText);
    const { deps } = makeDeps(spawnFn);

    const result = await runReviewerTurn(deps, {
      runId: 'run-env-only',
      worktreePath: '/tmp/wt',
      card: fakeCard,
      project: fakeProject,
      inputs: fakeInputs,
      sessionId: 'sess-1',
    });

    expect(result.verdict).toBe('approved');
    expect(result.threads).toHaveLength(1);
  });

  it('still blocks when a real defect is mixed with an environment finding', async () => {
    const assistantText = `<agenthub:review-verdict>
{
  "verdict":"changes_requested",
  "threads":[
    {"file_path":"General review feedback","line_start":null,"line_end":null,"body":"Review incomplete: could not inspect omitted files."},
    {"file_path":"server/foo.ts","line_start":42,"line_end":45,"body":"**[6/10]** Race on config.bin."}
  ]
}
</agenthub:review-verdict>`;
    const { spawnFn } = makeSpawnFake(assistantText);
    const { deps } = makeDeps(spawnFn);

    const result = await runReviewerTurn(deps, {
      runId: 'run-mixed',
      worktreePath: '/tmp/wt',
      card: fakeCard,
      project: fakeProject,
      inputs: fakeInputs,
      sessionId: 'sess-1',
    });

    expect(result.verdict).toBe('changes_requested');
    expect(result.threads).toHaveLength(2);
  });
});

describe('runReviewerTurn — scoped prompt (no transcript bleed)', () => {
  it('does not read session messages to build the user prompt', async () => {
    const assistantText = `OK.

<agenthub:review-verdict>{"verdict":"approved","threads":[]}</agenthub:review-verdict>`;
    const { spawnFn } = makeSpawnFake(assistantText);
    const { deps } = makeDeps(spawnFn);

    // `getMessages` is deliberately NOT supplied in the stmts pick —
    // attempting to read it would crash the test. Confirms the driver
    // does not pull transcript when scoping the prompt.
    await runReviewerTurn(deps, {
      runId: 'run-3',
      worktreePath: '/tmp/wt',
      card: fakeCard,
      project: fakeProject,
      inputs: fakeInputs,
      sessionId: 'sess-1',
    });

    // Confirm by absence: getSession is called once (worktree lookup),
    // addSessionAgent is called once (attach), but no transcript reads.
    const stmts = deps.stmts as unknown as {
      getSession: { get: { mock: { calls: unknown[][] } } };
    };
    expect(stmts.getSession.get.mock.calls).toHaveLength(1);
  });

  it('bounds user-prompt size to roughly the diff body length', async () => {
    const assistantText = `<agenthub:review-verdict>{"verdict":"approved"}</agenthub:review-verdict>`;
    const { spawnFn, capturedArgs } = makeSpawnFake(assistantText);
    const { deps } = makeDeps(spawnFn);

    const bigDiff = '+abc\n'.repeat(50); // ~200 bytes
    await runReviewerTurn(deps, {
      runId: 'run-4',
      worktreePath: '/tmp/wt',
      card: fakeCard,
      project: fakeProject,
      inputs: { ...fakeInputs, unifiedDiff: bigDiff },
      sessionId: 'sess-1',
    });

    expect(capturedArgs).toHaveLength(1);
    const argsBlob = capturedArgs[0]!.args.join('\n');
    // Production spawn keeps the unified diff off argv. The user prompt is
    // the ticket + rubric (~7.5 KB); a transcript-bleed or an inlined
    // corpus would be tens of KB, so 9 KB leaves rubric headroom while still
    // catching either.
    expect(argsBlob.length).toBeLessThan(9_000);
  });
});

describe('runReviewerTurn — defensive errors', () => {
  it('throws when no reviewer-role agent exists in the project', async () => {
    const noReviewerProject = {
      ...fakeProject,
      agents: [{ id: 'lead-1', name: 'Lead', engine: 'claude-code', role: 'lead' }],
    } as Project;
    const { spawnFn } = makeSpawnFake('ignored');
    const { deps } = makeDeps(spawnFn);

    await expect(
      runReviewerTurn(deps, {
        runId: 'run-x',
        worktreePath: '/tmp/wt',
        card: fakeCard,
        project: noReviewerProject,
        inputs: fakeInputs,
        sessionId: 'sess-1',
      }),
    ).rejects.toThrow(/no role:'reviewer' agent/);
  });

  it('throws when the reviewer message has no tail block', async () => {
    const assistantText = `Looks fine but I forgot the block.`;
    const { spawnFn } = makeSpawnFake(assistantText);
    const { deps } = makeDeps(spawnFn);

    await expect(
      runReviewerTurn(deps, {
        runId: 'run-y',
        worktreePath: '/tmp/wt',
        card: fakeCard,
        project: fakeProject,
        inputs: fakeInputs,
        sessionId: 'sess-1',
      }),
    ).rejects.toThrow(/without a parseable review verdict/);
  });

  it('throws when tail block is malformed', async () => {
    const assistantText = `Body.
<agenthub:review-verdict>{"verdict":"meh"}</agenthub:review-verdict>`;
    const { spawnFn } = makeSpawnFake(assistantText);
    const { deps } = makeDeps(spawnFn);

    await expect(
      runReviewerTurn(deps, {
        runId: 'run-z',
        worktreePath: '/tmp/wt',
        card: fakeCard,
        project: fakeProject,
        inputs: fakeInputs,
        sessionId: 'sess-1',
      }),
    ).rejects.toThrow(/malformed/);
  });

  it('throws when no sessionId is resolvable', async () => {
    const assistantText = `<agenthub:review-verdict>{"verdict":"approved"}</agenthub:review-verdict>`;
    const { spawnFn } = makeSpawnFake(assistantText);
    const { deps } = makeDeps(spawnFn);
    const orphanedCard = { ...fakeCard, session_id: null } as unknown as KanbanCardRow;

    await expect(
      runReviewerTurn(deps, {
        runId: 'run-q',
        worktreePath: '/tmp/wt',
        card: orphanedCard,
        project: fakeProject,
        inputs: fakeInputs,
        sessionId: null,
      }),
    ).rejects.toThrow(/no sessionId resolved/);
  });
});

describe('runReviewerTurn — cancellation', () => {
  it('respects a pre-aborted cancel signal before spawn', async () => {
    const { spawnFn } = makeSpawnFake('ignored');
    const { deps } = makeDeps(spawnFn);

    const signal = { aborted: true, onAbort: () => () => undefined };

    await expect(
      runReviewerTurn(deps, {
        runId: 'run-c',
        worktreePath: '/tmp/wt',
        card: fakeCard,
        project: fakeProject,
        inputs: fakeInputs,
        sessionId: 'sess-1',
        signal,
      }),
    ).rejects.toThrow(/cancelled/);
  });
});

// Eject lifecycle
// The reviewer must leave the session roster once its turn ends — clean
// verdict, parse failure, or a cancel that kills the CLI mid-turn. The
// flow is: attach (bring in) → review → remove (eject). The persisted
// review message stays in the timeline; only the session_agents row goes.

function sessionUpdatedBroadcasts(broadcast: ReturnType<typeof vi.fn>): unknown[] {
  return broadcast.mock.calls
    .map((c) => c[0] as { type?: string })
    .filter((m) => m?.type === 'session-updated');
}

describe('runReviewerTurn — eject lifecycle', () => {
  it('removes the reviewer from the session after a clean verdict', async () => {
    const assistantText = `Looks fine.

<agenthub:review-verdict>{"verdict":"approved","threads":[]}</agenthub:review-verdict>`;
    const { spawnFn } = makeSpawnFake(assistantText);
    const { deps, attached, removed, messages } = makeDeps(spawnFn);

    await runReviewerTurn(deps, {
      runId: 'run-eject-ok',
      worktreePath: '/tmp/wt',
      card: fakeCard,
      project: fakeProject,
      inputs: fakeInputs,
      sessionId: 'sess-1',
    });

    expect(attached).toHaveLength(1);
    expect(attached[0]).toMatchObject({ sessionId: 'sess-1', agentId: 'rev-1' });
    expect(removed).toEqual([{ sessionId: 'sess-1', participantId: attached[0]!.participantId }]);
    // The review message itself survives the eject — only the roster row goes.
    expect(messages).toHaveLength(1);
    expect(messages[0]?.agentId).toBe('rev-1');
    // Roster is broadcast for both the join and the leave so sidebars update live.
    const broadcast = deps.broadcast as unknown as ReturnType<typeof vi.fn>;
    expect(sessionUpdatedBroadcasts(broadcast).length).toBeGreaterThanOrEqual(2);
  });

  it('removes the reviewer even when the tail block is missing (throw path)', async () => {
    const { spawnFn } = makeSpawnFake('No block here.');
    const { deps, attached, removed } = makeDeps(spawnFn);

    await expect(
      runReviewerTurn(deps, {
        runId: 'run-eject-throw',
        worktreePath: '/tmp/wt',
        card: fakeCard,
        project: fakeProject,
        inputs: fakeInputs,
        sessionId: 'sess-1',
      }),
    ).rejects.toThrow(/without a parseable review verdict/);

    expect(removed).toEqual([{ sessionId: 'sess-1', participantId: attached[0]!.participantId }]);
  });

  it('removes the reviewer when a cancel aborts before spawn', async () => {
    const { spawnFn } = makeSpawnFake('ignored');
    const { deps, attached, removed } = makeDeps(spawnFn);
    const signal = { aborted: true, onAbort: () => () => undefined };

    await expect(
      runReviewerTurn(deps, {
        runId: 'run-eject-cancel',
        worktreePath: '/tmp/wt',
        card: fakeCard,
        project: fakeProject,
        inputs: fakeInputs,
        sessionId: 'sess-1',
        signal,
      }),
    ).rejects.toThrow(/cancelled/);

    // Reviewer was attached (bring-in happens before the spawn cancel check)
    // and then ejected by the finally.
    expect(attached).toHaveLength(1);
    expect(attached[0]).toMatchObject({ sessionId: 'sess-1', agentId: 'rev-1' });
    expect(removed).toEqual([{ sessionId: 'sess-1', participantId: attached[0]!.participantId }]);
  });
});

// Runtime engine failover
// The reviewer's configured engine can die mid-turn on usage exhaustion, an
// auth rejection, or a wedged provider that only surfaces as a timeout. Rather
// than failing the whole Finalize run, the reviewer turn re-runs the same
// scoped prompt on the next authenticated engine in the chain.

const VERDICT_OK = `Looks fine.

<agenthub:review-verdict>{"verdict":"approved","threads":[]}</agenthub:review-verdict>`;

describe('runReviewerTurn — engine failover', () => {
  it('switches to the next authenticated engine when the reviewer engine is usage-exhausted', async () => {
    const { spawnFn, capturedArgs } = makeDispatchSpawnFake([
      { bin: '/fake/claude', fail: 'Claude AI usage limit reached. Resets in 3 hours.' },
      { bin: '/fake/codex', codex: true, text: VERDICT_OK },
    ]);
    const probeAvailability = vi
      .fn()
      .mockResolvedValue(availabilityWith(['claude-code', 'codex-cli']));
    // Reviewer carries a Claude-specific model. If the failover carried it onto
    // Codex, the replacement CLI would be invoked with a model it does not
    // offer — the assertion on the codex `--model` arg below guards that.
    const { deps, messages } = makeDeps(spawnFn, {
      probeAvailability,
      getEnrichedAgent: vi.fn().mockReturnValue({ ...makeReviewer(), model: 'claude-opus-4-8' }),
    });

    const result = await runReviewerTurn(deps, {
      runId: 'run-failover',
      worktreePath: '/tmp/wt',
      card: fakeCard,
      project: fakeProject,
      inputs: fakeInputs,
      sessionId: 'sess-1',
    });

    // The review still completes — on Codex.
    expect(result.verdict).toBe('approved');
    // Both engines were spawned: claude first (died), then codex.
    expect(capturedArgs.map((c) => c.bin)).toEqual(['/fake/claude', '/fake/codex']);
    // The replacement CLI runs Codex's OWN default model, not the source
    // engine's Claude-specific reviewer model.
    const codexCall = capturedArgs.find((c) => c.bin === '/fake/codex')!;
    expect(codexCall.args).toContain('--model');
    expect(codexCall.args).toContain('gpt-6-sol');
    expect(codexCall.args).not.toContain('claude-opus-4-8');
    // A single message is persisted, carrying the switch banner above the review.
    expect(messages).toHaveLength(1);
    expect(messages[0]?.content).toContain('Switched to Codex');
    expect(messages[0]?.content).toContain('Looks fine.');
    expect(probeAvailability).toHaveBeenCalledTimes(1);
  });

  it('switches when the API spend limit arrives as the reviewer reply', async () => {
    const spendLimit =
      'API Error: 400 You have reached your specified API usage limits. You will regain access on 2027-02-01 at 00:00 UTC.';
    const { spawnFn, capturedArgs } = makeDispatchSpawnFake([
      { bin: '/fake/claude', apiError: spendLimit },
      { bin: '/fake/codex', codex: true, text: VERDICT_OK },
    ]);
    const { deps, messages } = makeDeps(spawnFn, {
      probeAvailability: vi.fn().mockResolvedValue(availabilityWith(['claude-code', 'codex-cli'])),
    });

    const result = await runReviewerTurn(deps, {
      runId: 'run-spend-limit',
      worktreePath: '/tmp/wt',
      card: fakeCard,
      project: fakeProject,
      inputs: fakeInputs,
      sessionId: 'sess-1',
    });

    expect(result.verdict).toBe('approved');
    // Not asked again for a verdict by an engine that cannot answer.
    expect(capturedArgs.map((c) => c.bin)).toEqual(['/fake/claude', '/fake/codex']);
    expect(messages[0]?.content).toContain('Switched to Codex');
    expect(messages[0]?.content).toContain('2027-02-01');
  });

  it('retries the same engine in place on a timeout with no output (no engine switch)', async () => {
    // No usage string, just the harness timeout wording: a wedged provider.
    const { spawnFn, capturedArgs } = makeSequenceSpawnFake([
      { fail: 'reviewer turn timed out after 5000ms' },
      VERDICT_OK,
    ]);
    const probeAvailability = vi
      .fn()
      .mockResolvedValue(availabilityWith(['claude-code', 'codex-cli']));
    const sleep = vi.fn().mockResolvedValue(undefined);
    const { deps } = makeDeps(spawnFn, { probeAvailability, sleep, random: () => 0 });

    const result = await runReviewerTurn(deps, {
      runId: 'run-timeout-retry',
      worktreePath: '/tmp/wt',
      card: fakeCard,
      project: fakeProject,
      inputs: fakeInputs,
      sessionId: 'sess-1',
    });

    expect(result.verdict).toBe('approved');
    expect(capturedArgs.map((c) => c.bin)).toEqual(['/fake/claude', '/fake/claude']);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(probeAvailability).not.toHaveBeenCalled();
  });

  it('fails over to grok-cli when Claude is exhausted and grok is authenticated', async () => {
    const { spawnFn, capturedArgs } = makeDispatchSpawnFake([
      { bin: '/fake/claude', fail: 'Claude AI usage limit reached.' },
      { bin: '/fake/grok', grok: true, text: VERDICT_OK },
    ]);
    const probeAvailability = vi
      .fn()
      .mockResolvedValue(availabilityWith(['claude-code', 'grok-cli']));
    const { deps } = makeDeps(spawnFn, { probeAvailability });

    const result = await runReviewerTurn(deps, {
      runId: 'run-grok-failover',
      worktreePath: '/tmp/wt',
      card: fakeCard,
      project: fakeProject,
      inputs: fakeInputs,
      sessionId: 'sess-1',
    });

    expect(result.verdict).toBe('approved');
    expect(capturedArgs.map((c) => c.bin)).toEqual(['/fake/claude', '/fake/grok']);
  });

  it('does not fail over a non-quota reviewer bug (surfaces the original error)', async () => {
    const { spawnFn, capturedArgs } = makeDispatchSpawnFake([
      { bin: '/fake/claude', fail: 'reviewer exited with code 1' },
    ]);
    const probeAvailability = vi
      .fn()
      .mockResolvedValue(availabilityWith(['claude-code', 'codex-cli']));
    const { deps } = makeDeps(spawnFn, { probeAvailability });

    await expect(
      runReviewerTurn(deps, {
        runId: 'run-nonfailover',
        worktreePath: '/tmp/wt',
        card: fakeCard,
        project: fakeProject,
        inputs: fakeInputs,
        sessionId: 'sess-1',
      }),
    ).rejects.toThrow(/exited with code 1/);
    // An unrecognized failure never walks the chain.
    expect(capturedArgs.map((c) => c.bin)).toEqual(['/fake/claude']);
    expect(probeAvailability).toHaveBeenCalledTimes(1);
  });

  it('throws ReviewerInfraStallError (usage-exhausted) when the chain is spent — no fallback engine authenticated', async () => {
    // The reviewer engine is quota-dead and NOTHING else is authenticated, so
    // planEngineFailover returns no-engine-available. This is the production
    // path the dispatch/orchestrator tests only inject: the turn must throw a
    // typed infra stall so the run parks as `review_stalled`, NOT `review_failed`.
    const { spawnFn, capturedArgs } = makeDispatchSpawnFake([
      { bin: '/fake/claude', fail: 'Claude AI usage limit reached. Resets in 3 hours.' },
    ]);
    const probeAvailability = vi.fn().mockResolvedValue(availabilityWith(['claude-code']));
    const { deps } = makeDeps(spawnFn, { probeAvailability });

    const err = await runReviewerTurn(deps, {
      runId: 'run-stall-usage',
      worktreePath: '/tmp/wt',
      card: fakeCard,
      project: fakeProject,
      inputs: fakeInputs,
      sessionId: 'sess-1',
    }).catch((e) => e);

    expect(err).toBeInstanceOf(ReviewerInfraStallError);
    expect((err as ReviewerInfraStallError).trigger).toBe('usage-exhausted');
    // The chain was walked but there was no engine to switch to.
    expect(capturedArgs.map((c) => c.bin)).toEqual(['/fake/claude']);
  });

  it('throws ReviewerModelUnavailableError on a repeated timeout with no output', async () => {
    const { spawnFn, capturedArgs } = makeDispatchSpawnFake([
      { bin: '/fake/claude', fail: 'reviewer turn timed out after 5000ms' },
    ]);
    const probeAvailability = vi.fn().mockResolvedValue(availabilityWith(['claude-code']));
    const sleep = vi.fn().mockResolvedValue(undefined);
    const { deps } = makeDeps(spawnFn, { probeAvailability, sleep });

    const err = await runReviewerTurn(deps, {
      runId: 'run-stall-timeout',
      worktreePath: '/tmp/wt',
      card: fakeCard,
      project: fakeProject,
      inputs: fakeInputs,
      sessionId: 'sess-1',
    }).catch((e) => e);

    expect(err).toBeInstanceOf(ReviewerModelUnavailableError);
    expect((err as ReviewerModelUnavailableError).providerCause).toBe('timeout_no_output');
    expect(capturedArgs).toHaveLength(4);
  });

  it('parks as ReviewerInfraStallError when the turn is usage-exhausted AND the availability probe hiccups', async () => {
    // The give-up path where the probe itself throws: without classifying the
    // ORIGINAL error, a quota outage that also broke the probe would leak as
    // review_failed. It must still park as a stall.
    const { spawnFn } = makeDispatchSpawnFake([
      { bin: '/fake/claude', fail: 'Claude AI usage limit reached. Resets in 3 hours.' },
    ]);
    const probeAvailability = vi.fn().mockRejectedValue(new Error('probe temporarily unreachable'));
    const { deps } = makeDeps(spawnFn, { probeAvailability });

    const err = await runReviewerTurn(deps, {
      runId: 'run-probe-stall',
      worktreePath: '/tmp/wt',
      card: fakeCard,
      project: fakeProject,
      inputs: fakeInputs,
      sessionId: 'sess-1',
    }).catch((e) => e);

    expect(err).toBeInstanceOf(ReviewerInfraStallError);
    expect((err as ReviewerInfraStallError).trigger).toBe('usage-exhausted');
  });

  it('still surfaces the raw error (review_failed path) when a NON-infra turn error coincides with a probe hiccup', async () => {
    const { spawnFn } = makeDispatchSpawnFake([
      { bin: '/fake/claude', fail: 'reviewer exited with code 1' },
    ]);
    const probeAvailability = vi.fn().mockRejectedValue(new Error('probe temporarily unreachable'));
    const { deps } = makeDeps(spawnFn, { probeAvailability });

    const err = await runReviewerTurn(deps, {
      runId: 'run-probe-bug',
      worktreePath: '/tmp/wt',
      card: fakeCard,
      project: fakeProject,
      inputs: fakeInputs,
      sessionId: 'sess-1',
    }).catch((e) => e);

    expect(err).not.toBeInstanceOf(ReviewerInfraStallError);
    expect((err as Error).message).toMatch(/exited with code 1/);
  });

  it('does not fail over a cancellation', async () => {
    const { spawnFn } = makeDispatchSpawnFake([
      { bin: '/fake/claude', fail: 'cancelled' },
      { bin: '/fake/codex', codex: true, text: VERDICT_OK },
    ]);
    const probeAvailability = vi
      .fn()
      .mockResolvedValue(availabilityWith(['claude-code', 'codex-cli']));
    const { deps } = makeDeps(spawnFn, { probeAvailability });
    const signal = { aborted: true, onAbort: () => () => undefined };

    await expect(
      runReviewerTurn(deps, {
        runId: 'run-cancel-nofailover',
        worktreePath: '/tmp/wt',
        card: fakeCard,
        project: fakeProject,
        inputs: fakeInputs,
        sessionId: 'sess-1',
        signal,
      }),
    ).rejects.toThrow(/cancelled/);
    // Cancellation must not trigger a probe or a switch.
    expect(probeAvailability).not.toHaveBeenCalled();
  });

  it("honors the session owner's per-user model pick for the fallback engine", async () => {
    // The owner has selected a non-default Codex model in the Reviewer model
    // dropdown (their per-user agentModelOverrides). On failover to Codex the
    // replacement CLI must run THAT model, not Codex's application default —
    // i.e. ownerUserId + agentId are still passed when resolving the fallback.
    const ownerId = 'owner-with-codex-pick';
    initOrgsDb();
    createUser({ id: ownerId, username: ownerId, passwordHash: 'x' });
    replaceUserPreferencesJson(ownerId, {
      agentModelOverrides: { 'rev-1': 'gpt-6-luna' },
    });

    const { spawnFn, capturedArgs } = makeDispatchSpawnFake([
      { bin: '/fake/claude', fail: 'Claude AI usage limit reached.' },
      { bin: '/fake/codex', codex: true, text: VERDICT_OK },
    ]);
    const probeAvailability = vi
      .fn()
      .mockResolvedValue(availabilityWith(['claude-code', 'codex-cli']));
    // Config advertises a second selectable Codex model so the owner's pick is
    // distinguishable from the default.
    const configWithCodexPick = {
      ...fakeConfig,
      engineValidModels: {
        ...fakeConfig.engineValidModels,
        'codex-cli': ['gpt-6-sol', 'gpt-6-luna'],
      },
    } as unknown as AppConfig;
    const { deps } = makeDeps(spawnFn, {
      probeAvailability,
      getConfig: () => configWithCodexPick,
      getEnrichedAgent: vi.fn().mockReturnValue({ ...makeReviewer(), model: 'claude-opus-4-8' }),
    });
    const getSession = (
      deps as unknown as { stmts: { getSession: { get: ReturnType<typeof vi.fn> } } }
    ).stmts.getSession.get;
    getSession.mockReturnValue({ ...fakeSession, owner_user_id: ownerId });

    const result = await runReviewerTurn(deps, {
      runId: 'run-owner-model-pick',
      worktreePath: '/tmp/wt',
      card: fakeCard,
      project: fakeProject,
      inputs: fakeInputs,
      sessionId: 'sess-1',
    });

    expect(result.verdict).toBe('approved');
    const codexCall = capturedArgs.find((c) => c.bin === '/fake/codex')!;
    expect(codexCall.args).toContain('--model');
    // Owner's dropdown pick wins over the Codex default (gpt-6-sol).
    expect(codexCall.args).toContain('gpt-6-luna');
    expect(codexCall.args).not.toContain('gpt-6-sol');
    expect(codexCall.args).not.toContain('claude-opus-4-8');
  });
});

describe('restrictToSpawnableEngines', () => {
  it('keeps grok-cli available now that the in-session reviewer can spawn it', () => {
    const restricted = restrictToSpawnableEngines(
      availabilityWith(['claude-code', 'codex-cli', 'grok-cli']),
    );
    expect(restricted['grok-cli'].available).toBe(true);
    expect(restricted['claude-code'].available).toBe(true);
    expect(restricted['codex-cli'].available).toBe(true);
  });

  it('leaves an already-unavailable grok entry as-is', () => {
    const restricted = restrictToSpawnableEngines(availabilityWith(['claude-code']));
    expect(restricted['grok-cli'].available).toBe(false);
  });
});

describe('runReviewerTurn — shares the session process slot with a live chat turn', () => {
  const verdictText = `Looks fine.

<agenthub:review-verdict>
{"verdict":"approved","threads":[]}
</agenthub:review-verdict>`;

  it('leaves a running chat turn registered instead of displacing or deleting it', async () => {
    const chatTurn = { kill: vi.fn() };
    const activeProcesses = new Map<string, unknown>([['sess-1', chatTurn]]);
    const { spawnFn } = makeSpawnFake(verdictText);
    const { deps } = makeDeps(spawnFn, { activeProcesses });

    const result = await runReviewerTurn(deps as never, {
      runId: 'run-1',
      worktreePath: '/tmp/wt',
      card: fakeCard,
      project: fakeProject,
      inputs: fakeInputs,
      sessionId: 'sess-1',
    });

    expect(result.verdict).toBe('approved');
    expect(activeProcesses.get('sess-1')).toBe(chatTurn);
  });

  it('registers and releases its own handle when the slot is free', async () => {
    const activeProcesses = new Map<string, unknown>();
    const { spawnFn } = makeSpawnFake(verdictText);
    const { deps } = makeDeps(spawnFn, { activeProcesses });

    await runReviewerTurn(deps as never, {
      runId: 'run-1',
      worktreePath: '/tmp/wt',
      card: fakeCard,
      project: fakeProject,
      inputs: fakeInputs,
      sessionId: 'sess-1',
    });

    expect(activeProcesses.has('sess-1')).toBe(false);
  });
});

// Provider errors that pass on their own: retry in place

const CODEX_CAPACITY = 'Selected model is at capacity. Please try a different model.';

type ProviderStep =
  | { bin: string; text: string; codex?: boolean }
  | { bin: string; codexFail: string }
  | { bin: string; fail: string };

/** Spawn fake driven by an ordered list of steps (one per spawn). */
function makeStepSpawnFake(steps: ProviderStep[]): {
  spawnFn: typeof import('child_process').spawn;
  capturedArgs: Array<{ bin: string; args: string[] }>;
} {
  const captured: Array<{ bin: string; args: string[] }> = [];
  let call = 0;
  const spawnFn = ((bin: string, args: string[]) => {
    captured.push({ bin, args });
    const step = steps[Math.min(call, steps.length - 1)]!;
    call++;
    const proc = new FakeProc();
    setImmediate(() => {
      if ('codexFail' in step) {
        // What codex exec --json prints when the provider refuses the turn.
        proc.stdout.emit(
          'data',
          Buffer.from(
            JSON.stringify({ type: 'error', message: step.codexFail }) +
              '\n' +
              JSON.stringify({ type: 'turn.failed', error: { message: step.codexFail } }) +
              '\n',
          ),
        );
        proc.emit('close', 1);
        return;
      }
      if ('fail' in step) {
        proc.stderr.emit('data', Buffer.from(step.fail));
        proc.emit('close', 1);
        return;
      }
      if (step.codex) {
        proc.stdout.emit(
          'data',
          Buffer.from(
            JSON.stringify({
              type: 'item.completed',
              item: { id: 'msg-1', type: 'agent_message', text: step.text },
            }) + '\n',
          ),
        );
        proc.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'turn.completed' }) + '\n'));
      } else {
        proc.stdout.emit(
          'data',
          Buffer.from(
            JSON.stringify({
              type: 'assistant',
              message: { content: [{ type: 'text', text: step.text }] },
            }) + '\n',
          ),
        );
        proc.stdout.emit(
          'data',
          Buffer.from(JSON.stringify({ type: 'result', is_error: false }) + '\n'),
        );
      }
      proc.emit('close', 0);
    });
    return proc as unknown as ChildProcess;
  }) as unknown as typeof import('child_process').spawn;
  return { spawnFn, capturedArgs: captured };
}

function codexReviewer(extra: Record<string, unknown> = {}): EnrichedAgent {
  return { ...makeReviewer(), engine: 'codex-cli', model: 'gpt-6-sol', ...extra } as EnrichedAgent;
}

const turnArgs = (runId: string) => ({
  runId,
  worktreePath: '/tmp/wt',
  card: fakeCard,
  project: fakeProject,
  inputs: fakeInputs,
  sessionId: 'sess-1',
});

describe('runReviewerTurn: transient provider errors', () => {
  it('retries a Codex "at capacity" failure in place, with backoff, and posts one message', async () => {
    const { spawnFn, capturedArgs } = makeStepSpawnFake([
      { bin: '/fake/codex', codexFail: CODEX_CAPACITY },
      { bin: '/fake/codex', codexFail: CODEX_CAPACITY },
      { bin: '/fake/codex', codex: true, text: VERDICT_OK },
    ]);
    const sleep = vi.fn().mockResolvedValue(undefined);
    const reportPhaseDetail = vi.fn();
    const probeAvailability = vi
      .fn()
      .mockResolvedValue(availabilityWith(['claude-code', 'codex-cli']));
    const { deps, messages } = makeDeps(spawnFn, {
      sleep,
      random: () => 0,
      reportPhaseDetail,
      probeAvailability,
      getEnrichedAgent: vi.fn().mockReturnValue(codexReviewer()),
    });

    const result = await runReviewerTurn(deps, turnArgs('run-capacity'));

    expect(result.verdict).toBe('approved');
    expect(result.reviewedBy).toEqual({ engine: 'codex-cli', model: 'gpt-6-sol', fallback: false });
    expect(capturedArgs.map((c) => c.bin)).toEqual(['/fake/codex', '/fake/codex', '/fake/codex']);
    // Exponential with equal jitter at random()=0: half of 20s, then half of 40s.
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([10_000, 20_000]);
    // No engine walk: another engine was available but is never used silently.
    expect(probeAvailability).not.toHaveBeenCalled();
    // One reviewer message, one thinking event: a retry does not double-post.
    expect(messages).toHaveLength(1);
    const thinking = (deps.broadcast as ReturnType<typeof vi.fn>).mock.calls.filter(
      (c) => (c[0] as { type: string }).type === 'thinking',
    );
    expect(thinking).toHaveLength(1);
    // The run shows the wait, then clears it once the retry runs.
    const details = reportPhaseDetail.mock.calls.map((c) => c[1]);
    expect(details[0]).toMatchObject({
      kind: 'review_retry_wait',
      engine: 'codex-cli',
      model: 'gpt-6-sol',
      cause: 'capacity',
      attempt: 2,
      maxAttempts: 4,
      nextEngine: null,
    });
    expect(details[details.length - 1]).toBeNull();
  });

  it('clears the wait before the next attempt starts, not when it finishes', async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let calls = 0;
    const reportPhaseDetail = vi.fn();
    let detailsWhenRetryStarted: unknown[] = [];
    const base = makeStepSpawnFake([{ bin: '/fake/codex', codexFail: CODEX_CAPACITY }]).spawnFn;
    const spawnFn = ((bin: string, args: string[], opts: unknown) => {
      calls++;
      if (calls === 1) return (base as unknown as (...a: unknown[]) => unknown)(bin, args, opts);
      // The retry is in flight: hold it open and look at what the run shows.
      detailsWhenRetryStarted = reportPhaseDetail.mock.calls.map((c) => c[1]);
      const proc = new FakeProc();
      void held.then(() => {
        proc.stdout.emit(
          'data',
          Buffer.from(
            JSON.stringify({
              type: 'item.completed',
              item: { id: 'msg-1', type: 'agent_message', text: VERDICT_OK },
            }) +
              '\n' +
              JSON.stringify({ type: 'turn.completed' }) +
              '\n',
          ),
        );
        proc.emit('close', 0);
      });
      return proc as unknown as ChildProcess;
    }) as unknown as typeof import('child_process').spawn;
    const onRetryWait = vi.fn();
    const { deps } = makeDeps(spawnFn, {
      sleep: vi.fn().mockResolvedValue(undefined),
      reportPhaseDetail,
      getEnrichedAgent: vi.fn().mockReturnValue(codexReviewer()),
    });

    const done = runReviewerTurn(deps, turnArgs('run-clear-before-retry'));
    await vi.waitFor(() => expect(calls).toBe(2));
    expect(
      detailsWhenRetryStarted.map((d) => (d as { kind?: string } | null)?.kind ?? null),
    ).toEqual(['review_retry_wait', null]);
    release();
    await done;
    expect(onRetryWait).not.toHaveBeenCalled();
  });

  it('clears an on-demand wait before the next attempt starts', async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let calls = 0;
    const onRetryWait = vi.fn();
    let waitsWhenRetryStarted: unknown[] = [];
    const base = makeStepSpawnFake([{ bin: '/fake/codex', codexFail: CODEX_CAPACITY }]).spawnFn;
    const spawnFn = ((bin: string, args: string[], opts: unknown) => {
      calls++;
      if (calls === 1) return (base as unknown as (...a: unknown[]) => unknown)(bin, args, opts);
      waitsWhenRetryStarted = onRetryWait.mock.calls.map((c) => c[0]);
      const proc = new FakeProc();
      void held.then(() => {
        proc.stdout.emit(
          'data',
          Buffer.from(
            JSON.stringify({
              type: 'item.completed',
              item: { id: 'msg-1', type: 'agent_message', text: VERDICT_OK },
            }) +
              '\n' +
              JSON.stringify({ type: 'turn.completed' }) +
              '\n',
          ),
        );
        proc.emit('close', 0);
      });
      return proc as unknown as ChildProcess;
    }) as unknown as typeof import('child_process').spawn;
    const { deps } = makeDeps(spawnFn, {
      sleep: vi.fn().mockResolvedValue(undefined),
      getEnrichedAgent: vi.fn().mockReturnValue(codexReviewer()),
    });

    const done = runReviewerTurn(deps, {
      ...turnArgs('review-2'),
      onDemand: { reviewId: 'review-2', label: 'Review', onRetryWait },
    });
    await vi.waitFor(() => expect(calls).toBe(2));
    expect(waitsWhenRetryStarted).toHaveLength(2);
    expect(waitsWhenRetryStarted[1]).toBeNull();
    release();
    await done;
  });

  it('honours a provider retry-after longer than the backoff', async () => {
    const rateLimited =
      'API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"Number of request tokens has exceeded your per-minute rate limit"}} retry-after: 90';
    const { spawnFn } = makeStepSpawnFake([
      { bin: '/fake/claude', fail: rateLimited },
      { bin: '/fake/claude', text: VERDICT_OK },
    ]);
    const sleep = vi.fn().mockResolvedValue(undefined);
    const { deps } = makeDeps(spawnFn, { sleep, random: () => 0 });

    await runReviewerTurn(deps, turnArgs('run-retry-after'));

    expect(sleep.mock.calls[0]?.[0]).toBe(90_000);
  });

  it('gives up after the attempt budget with an infrastructure error naming engine and model', async () => {
    const { spawnFn, capturedArgs } = makeStepSpawnFake([
      { bin: '/fake/codex', codexFail: CODEX_CAPACITY },
    ]);
    const sleep = vi.fn().mockResolvedValue(undefined);
    const reportPhaseDetail = vi.fn();
    const { deps, messages } = makeDeps(spawnFn, {
      sleep,
      reportPhaseDetail,
      getEnrichedAgent: vi.fn().mockReturnValue(codexReviewer()),
    });

    const err = await runReviewerTurn(deps, turnArgs('run-exhaust')).catch((e) => e);

    expect(err).toBeInstanceOf(ReviewerModelUnavailableError);
    expect((err as Error).message).toContain('gpt-6-sol on codex-cli');
    expect((err as Error).message).toContain('was at capacity after 4 attempts');
    expect(capturedArgs).toHaveLength(4);
    expect(sleep).toHaveBeenCalledTimes(3);
    expect(messages).toHaveLength(0);
    expect(reportPhaseDetail.mock.calls.at(-1)?.[1]).toEqual({
      kind: 'review_model_unavailable',
      engine: 'codex-cli',
      model: 'gpt-6-sol',
      cause: 'capacity',
      attempts: 4,
    });
  });

  it('switches to the configured fallback model after the first failures and says so', async () => {
    const overloaded =
      'API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}';
    const { spawnFn, capturedArgs } = makeStepSpawnFake([
      { bin: '/fake/claude', fail: overloaded },
      { bin: '/fake/claude', fail: overloaded },
      { bin: '/fake/codex', codex: true, text: VERDICT_OK },
    ]);
    const sleep = vi.fn().mockResolvedValue(undefined);
    const reportPhaseDetail = vi.fn();
    const { deps, messages } = makeDeps(spawnFn, {
      sleep,
      reportPhaseDetail,
      getEnrichedAgent: vi.fn().mockReturnValue({
        ...makeReviewer(),
        model: 'claude-opus-4-8',
        reviewFallback: { engine: 'codex-cli', model: 'gpt-6-sol' },
      }),
    });

    const result = await runReviewerTurn(deps, turnArgs('run-fallback'));

    expect(capturedArgs.map((c) => c.bin)).toEqual(['/fake/claude', '/fake/claude', '/fake/codex']);
    const codexCall = capturedArgs[2]!;
    expect(codexCall.args).toContain('gpt-6-sol');
    expect(result.reviewedBy).toEqual({ engine: 'codex-cli', model: 'gpt-6-sol', fallback: true });
    expect(messages).toHaveLength(1);
    expect(messages[0]?.content).toContain('Reviewed with the fallback model gpt-6-sol (Codex)');
    // The second wait announces the switch before it happens.
    const waits = reportPhaseDetail.mock.calls.map((c) => c[1]).filter(Boolean);
    expect(waits[1]).toMatchObject({ nextEngine: 'codex-cli', nextModel: 'gpt-6-sol' });
  });

  it('never switches model when no fallback is configured', async () => {
    const { spawnFn, capturedArgs } = makeStepSpawnFake([
      { bin: '/fake/claude', fail: 'API Error: 529 Overloaded' },
    ]);
    const probeAvailability = vi
      .fn()
      .mockResolvedValue(availabilityWith(['claude-code', 'codex-cli', 'grok-cli']));
    const { deps } = makeDeps(spawnFn, {
      sleep: vi.fn().mockResolvedValue(undefined),
      probeAvailability,
    });

    await expect(runReviewerTurn(deps, turnArgs('run-no-fallback'))).rejects.toBeInstanceOf(
      ReviewerModelUnavailableError,
    );
    expect(new Set(capturedArgs.map((c) => c.bin))).toEqual(new Set(['/fake/claude']));
    expect(probeAvailability).not.toHaveBeenCalled();
  });

  it('does not retry an authentication failure', async () => {
    const { spawnFn, capturedArgs } = makeStepSpawnFake([
      {
        bin: '/fake/claude',
        fail: 'API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}',
      },
    ]);
    const sleep = vi.fn().mockResolvedValue(undefined);
    const probeAvailability = vi.fn().mockResolvedValue(availabilityWith(['claude-code']));
    const { deps } = makeDeps(spawnFn, { sleep, probeAvailability });

    const err = await runReviewerTurn(deps, turnArgs('run-auth')).catch((e) => e);

    expect(sleep).not.toHaveBeenCalled();
    expect(capturedArgs).toHaveLength(1);
    expect(err).toBeInstanceOf(ReviewerInfraStallError);
    expect((err as ReviewerInfraStallError).trigger).toBe('engine-auth');
  });

  it('does not retry a model the account cannot use, and says so plainly', async () => {
    const { spawnFn, capturedArgs } = makeStepSpawnFake([
      {
        bin: '/fake/claude',
        fail: 'API Error: 404 {"type":"error","error":{"type":"not_found_error","message":"model: claude-nope"}}',
      },
    ]);
    const sleep = vi.fn().mockResolvedValue(undefined);
    const { deps } = makeDeps(spawnFn, { sleep });

    const err = await runReviewerTurn(deps, turnArgs('run-model-access')).catch((e) => e);

    expect(sleep).not.toHaveBeenCalled();
    expect(capturedArgs).toHaveLength(1);
    expect((err as Error).message).toContain('is not available to this account');
    expect(err).not.toBeInstanceOf(ReviewerModelUnavailableError);
  });

  it('stops immediately when cancelled during a backoff wait', async () => {
    const { spawnFn } = makeStepSpawnFake([{ bin: '/fake/codex', codexFail: CODEX_CAPACITY }]);
    const listeners: Array<() => void> = [];
    const signal = {
      aborted: false,
      onAbort(l: () => void) {
        listeners.push(l);
        return () => {};
      },
    };
    const reportPhaseDetail = vi.fn((_runId: string, detail: unknown) => {
      // Cancel as soon as the wait is shown (real 20s+ backoff timer).
      if (detail && (detail as { kind: string }).kind === 'review_retry_wait') {
        signal.aborted = true;
        for (const l of listeners.splice(0)) l();
      }
    });
    const { deps } = makeDeps(spawnFn, {
      reportPhaseDetail,
      getEnrichedAgent: vi.fn().mockReturnValue(codexReviewer()),
    });

    const started = Date.now();
    const err = await runReviewerTurn(deps, { ...turnArgs('run-cancel-wait'), signal }).catch(
      (e) => e,
    );

    expect((err as Error).message).toBe('cancelled');
    expect(Date.now() - started).toBeLessThan(2_000);
    // The wait is cleared, not left on the run.
    expect(reportPhaseDetail.mock.calls.at(-1)?.[1]).toBeNull();
  });

  it('gives an on-demand review a shorter budget and shows the wait on the review', async () => {
    const { spawnFn, capturedArgs } = makeStepSpawnFake([
      { bin: '/fake/codex', codexFail: CODEX_CAPACITY },
    ]);
    const sleep = vi.fn().mockResolvedValue(undefined);
    const reportPhaseDetail = vi.fn();
    const onRetryWait = vi.fn();
    const { deps } = makeDeps(spawnFn, {
      sleep,
      random: () => 0,
      reportPhaseDetail,
      getEnrichedAgent: vi.fn().mockReturnValue(codexReviewer()),
    });

    const err = await runReviewerTurn(deps, {
      ...turnArgs('review-1'),
      onDemand: { reviewId: 'review-1', label: 'Review', onRetryWait },
    }).catch((e) => e);

    expect(err).toBeInstanceOf(ReviewerModelUnavailableError);
    expect(capturedArgs).toHaveLength(2);
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([2_500]);
    expect(onRetryWait.mock.calls[0]?.[0]).toContain('gpt-6-sol (Codex) is at capacity');
    expect(onRetryWait.mock.calls.at(-1)?.[0]).toBeNull();
    // On-demand reviews have no Finalize run to annotate.
    expect(reportPhaseDetail).not.toHaveBeenCalled();
  });
});

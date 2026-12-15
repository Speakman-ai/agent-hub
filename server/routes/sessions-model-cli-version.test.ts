import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RouteDeps, SessionRow } from '../types.js';

// The CLI version probe is mocked: no real CLI runs.
const probe = vi.hoisted(() => vi.fn<(bin: string) => Promise<string | null>>());
vi.mock('../engine-cli-version-probe.js', () => ({
  probeEngineCliVersion: probe,
  forgetEngineCliVersion: vi.fn(),
}));

const { default: createSessionRoutes } = await import('./sessions.js');

function makeSession(overrides: Partial<SessionRow> = {}): SessionRow {
  return {
    id: 'sess-1',
    agent_id: 'agent-1',
    name: 'Claude session',
    engine: 'claude-code',
    model: 'claude-opus-5-5',
    owner_user_id: 'user-owner',
    engine_session_id: null,
    use_worktree: 1,
    worktree_path: '/tmp/worktree',
    worktree_branch: 'feature/x',
    git_worktree_detected: 1,
    changes_ready: null,
    stale_pr_notified_at: null,
    ask_mode: 0,
    reasoning_effort: null,
    cron_id: null,
    created_at: '2026-07-13 17:00:00',
    updated_at: '2026-07-13 17:00:00',
    deleted_at: null,
    finalize_automation: 'manual',
    state: 'waiting_for_user_input',
    ...overrides,
  } as SessionRow;
}

function makeApp(options: { session?: Partial<SessionRow> } = {}) {
  const session = makeSession(options.session);
  const stmts = {
    updateSessionModel: {
      run: vi.fn((model: string) => {
        session.model = model;
      }),
    },
    getSession: { get: vi.fn(() => session) },
    getActiveTask: { get: vi.fn(() => undefined as unknown) },
    getSessionAgents: { all: vi.fn(() => []) },
    getKanbanCardBySession: { get: vi.fn(() => undefined) },
  };
  const deps = {
    stmts,
    config: {
      publicUrl: null,
      dataDir: '/tmp/data',
      engineValidModels: {
        'claude-code': ['claude-opus-5-5', 'claude-fable-5-2'],
      },
    },
    getEnrichedAgent: vi.fn(() => ({
      id: 'agent-1',
      name: 'Agent Hub Dev',
      color: '#333333',
      role: 'dev',
      projectId: 'agent-hub',
      projectName: 'agent-hub',
    })),
    broadcast: vi.fn(),
    activeProcesses: new Map(),
    handleChat: vi.fn().mockResolvedValue(undefined),
  } as unknown as RouteDeps;
  const app = express();
  app.use(express.json());
  app.use(createSessionRoutes(deps));
  return { app, session, stmts, deps };
}

describe('PUT /api/sessions/:sessionId/model — installed CLI version', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    probe.mockReset();
  });

  it('refuses a model the installed CLI is too old for, before saving or starting a turn', async () => {
    probe.mockResolvedValue('2.1.281');
    const { app, stmts, deps } = makeApp({ session: { state: 'working' } });

    const res = await request(app)
      .put('/api/sessions/sess-1/model')
      .send({ model: 'claude-fable-5-2' })
      .expect(409);

    expect(res.body.code).toBe('cli_version_unsupported');
    expect(res.body.installedVersion).toBe('2.1.281');
    expect(res.body.requiredVersion).toBe('2.1.290');
    expect(res.body.error).toMatch(/2\.1\.281.*2\.1\.290 or newer.*claude update/);
    expect(stmts.updateSessionModel.run).not.toHaveBeenCalled();
    expect(deps.handleChat).not.toHaveBeenCalled();
  });

  it('saves the model when the installed CLI is new enough', async () => {
    probe.mockResolvedValue('2.1.290');
    const { app, stmts } = makeApp();
    await request(app)
      .put('/api/sessions/sess-1/model')
      .send({ model: 'claude-fable-5-2' })
      .expect(200);
    expect(stmts.updateSessionModel.run).toHaveBeenCalledWith('claude-fable-5-2', 'sess-1');
  });

  it('refuses to write the model when the engine changed while the probe ran', async () => {
    const { app, stmts, session } = makeApp();
    probe.mockImplementation(async () => {
      // PUT /engine lands while the version probe is still running.
      session.engine = 'codex-cli';
      session.model = 'gpt-6-astra';
      return '2.1.300';
    });

    const res = await request(app)
      .put('/api/sessions/sess-1/model')
      .send({ model: 'claude-fable-5-2' })
      .expect(409);

    expect(res.body.code).toBe('engine_changed');
    expect(stmts.updateSessionModel.run).not.toHaveBeenCalled();
    expect(session.model).toBe('gpt-6-astra');
  });

  it('does not let an earlier pick overwrite a later one while its probe runs', async () => {
    const { app, stmts, session, deps } = makeApp({ session: { state: 'working' } });
    let releaseProbe!: (v: string) => void;
    probe.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          releaseProbe = resolve;
        }),
    );

    // Opus -> Fable starts a probe that has not answered yet.
    const first = request(app)
      .put('/api/sessions/sess-1/model')
      .send({ model: 'claude-fable-5-2' });
    const firstDone = first.then((r) => r);
    await vi.waitFor(() => expect(probe).toHaveBeenCalled());

    // Re-picking the saved model (Opus) completes at once: no probe, no change.
    await request(app)
      .put('/api/sessions/sess-1/model')
      .send({ model: 'claude-opus-5-5' })
      .expect(200);

    releaseProbe('2.1.300');
    const res = await firstDone;
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('superseded');
    expect(session.model).toBe('claude-opus-5-5');
    expect(stmts.updateSessionModel.run).not.toHaveBeenCalledWith('claude-fable-5-2', 'sess-1');
    expect(deps.handleChat).not.toHaveBeenCalled();
  });

  it('does not judge a desktop-run session by the Hub’s CLI', async () => {
    // The Hub has 2.1.281; the session runs on a desktop that may have 2.1.290+.
    probe.mockResolvedValue('2.1.281');
    const { app, stmts } = makeApp({
      session: {
        runner_kind: 'desktop',
        runner_machine_id: 'mac-1',
        runner_machine_name: 'Laptop',
      } as Partial<SessionRow>,
    });
    await request(app)
      .put('/api/sessions/sess-1/model')
      .send({ model: 'claude-fable-5-2' })
      .expect(200);
    expect(probe).not.toHaveBeenCalled();
    expect(stmts.updateSessionModel.run).toHaveBeenCalledWith('claude-fable-5-2', 'sess-1');
  });
});

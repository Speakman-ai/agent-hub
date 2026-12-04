import { createEditorBridge, type EditorBridgeTarget } from './code-mode-editor-bridge.js';
import { SHIP_STATE_VERSION, type ShipState } from './code-mode-editor-protocol.js';
import { createEditorFinalize, START_HOLD_MS } from './code-mode-finalize.js';

const LOCAL: EditorBridgeTarget = {
  sessionId: 'local-1',
  hubUrl: 'http://127.0.0.1:3051',
  projectId: 'my-app',
};
const REMOTE: EditorBridgeTarget = {
  sessionId: 'desk-1',
  hubUrl: 'https://hub.example.com/prefix/',
  projectId: 'agent-hub',
};

interface HubCall {
  method: string;
  url: string;
  body: unknown;
  key: string | undefined;
}

type Route = (call: HubCall) => Response;

/** A fake Hub: answers by `METHOD path` and records every call. */
function fakeHub(routes: Record<string, Route>) {
  const calls: HubCall[] = [];
  const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
    const headers = init.headers as Record<string, string>;
    const call: HubCall = {
      method: init.method ?? 'GET',
      url,
      body: init.body ? JSON.parse(String(init.body)) : undefined,
      key: headers['X-API-Key'],
    };
    calls.push(call);
    const path = new URL(url).pathname.replace(/^\/prefix/, '');
    const route = routes[`${call.method} ${path}`];
    if (!route) return new Response('not found', { status: 404 });
    return route(call);
  });
  return { calls, fetch: fetchMock as unknown as typeof fetch };
}

function state(run: Partial<NonNullable<ShipState['run']>> | null): ShipState {
  return {
    version: SHIP_STATE_VERSION,
    sessionId: 's',
    hubReachable: true,
    run: run
      ? {
          id: 'run-7',
          status: 'running',
          phase: 'tasks',
          level: 'push',
          startedAt: '2026-12-04T10:00:00.000Z',
          finishedAt: null,
          active: true,
          outcome: null,
          failureReason: null,
          prUrl: null,
          reviewerVerdict: null,
          pushedLevel: null,
          ranOn: null,
          prMerge: null,
          ...run,
        }
      : null,
    jobs: [],
    failures: [],
    findings: [],
  };
}

function setup(routes: Record<string, Route>, current: ShipState | null = state(null)) {
  const hub = fakeHub(routes);
  const refresh = vi.fn(async () => current);
  const finalize = createEditorFinalize({
    getKey: (url) => (url.startsWith('http://127.0.0.1') ? '' : 'ahub_personal'),
    machineId: (target) => (target === LOCAL ? null : 'machine-1'),
    refresh,
    fetch: hub.fetch,
  });
  return { finalize, calls: hub.calls, refresh };
}

const json = (body: unknown, status = 200) => Response.json(body, { status });

describe('starting Finalize from the editor', () => {
  it('local session: sets the level, then starts a full run like the panel', async () => {
    const { finalize, calls, refresh } = setup({
      'GET /api/sessions/local-1': () => json({ id: 'local-1', finalize_automation: 'manual' }),
      'PATCH /api/sessions/local-1': () => json({ id: 'local-1', finalize_automation: 'merge' }),
      'POST /api/projects/my-app/sessions/local-1/finalize': () =>
        json({ run_id: 'run-9', status: 'queued', reused: false, card_id: 'c1' }),
    });
    expect(await finalize.start(LOCAL, 'merge')).toEqual({
      ok: true,
      value: { status: 'queued', runId: 'run-9', message: null },
    });
    expect(calls.map((c) => [c.method, c.url, c.body])).toEqual([
      ['GET', 'http://127.0.0.1:3051/api/sessions/local-1', undefined],
      ['PATCH', 'http://127.0.0.1:3051/api/sessions/local-1', { finalize_automation: 'merge' }],
      [
        'POST',
        'http://127.0.0.1:3051/api/projects/my-app/sessions/local-1/finalize',
        // The bundled server never hands off, so no machine id.
        { mode: 'full' },
      ],
    ]);
    expect(refresh).toHaveBeenCalledWith('local-1');
  });

  it('desktop-run session: sends the machine id with the personal key; the Hub hands off', async () => {
    const { finalize, calls } = setup({
      'GET /api/sessions/desk-1': () => json({ id: 'desk-1', finalize_automation: 'push' }),
      'POST /api/projects/agent-hub/sessions/desk-1/finalize': () =>
        json(
          {
            ok: true,
            run_id: null,
            status: 'handing_off',
            message: 'Handing this session off to the Hub: Laptop is pushing its branch.',
          },
          202,
        ),
    });
    expect(await finalize.start(REMOTE, 'push')).toEqual({
      ok: true,
      value: {
        status: 'handing_off',
        runId: null,
        message: 'Handing this session off to the Hub: Laptop is pushing its branch.',
      },
    });
    // Same level: no PATCH.
    expect(calls.map((c) => c.method)).toEqual(['GET', 'POST']);
    expect(calls[1]).toMatchObject({
      url: 'https://hub.example.com/prefix/api/projects/agent-hub/sessions/desk-1/finalize',
      body: { mode: 'full', machineId: 'machine-1' },
      key: 'ahub_personal',
    });
  });

  it('sends the engine picked with Review with another engine, and whether to keep it', async () => {
    const { finalize, calls } = setup({
      'GET /api/sessions/desk-1': () => json({ id: 'desk-1', finalize_automation: 'push' }),
      'POST /api/projects/agent-hub/sessions/desk-1/finalize': () =>
        json({ ok: true, run_id: null, status: 'finalizing_local', message: 'running' }, 202),
    });
    const result = await finalize.start(REMOTE, 'push', { engine: 'claude-code', remember: true });
    expect(result.ok).toBe(true);
    expect(calls[1]).toMatchObject({
      body: {
        mode: 'full',
        machineId: 'machine-1',
        reviewerEngine: 'claude-code',
        rememberReviewerEngine: true,
      },
    });
  });

  it.each([
    [
      'a run already in flight',
      409,
      {
        error: 'in_flight',
        run_id: 'r',
        status: 'running',
        message: 'A Finalize run is already in flight for this branch + head SHA.',
      },
    ],
    [
      'the laptop offline for the hand-off',
      409,
      {
        error: 'desktop_runner_offline',
        message: 'Laptop is not connected. Open the Agent Hub desktop app there and try again.',
      },
    ],
    [
      'nothing to finalize',
      400,
      { error: 'no_committable_changes', message: 'There are no commits on this branch to ship.' },
    ],
  ])('passes the Hub refusal through verbatim: %s', async (_label, status, body) => {
    const { finalize, refresh } = setup({
      'GET /api/sessions/desk-1': () => json({ finalize_automation: 'merge' }),
      'POST /api/projects/agent-hub/sessions/desk-1/finalize': () => json(body, status),
    });
    expect(await finalize.start(REMOTE, 'merge')).toEqual({
      ok: false,
      error: 'refused',
      message: body.message,
      hubError: body.error,
    });
    // Only the in-progress check before the start; no refresh after a refusal.
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['working', { active: true }],
    ['about to push on its own', { active: false, status: 'ready_to_push', level: 'merge' }],
  ])('refuses before touching the session level while a run is %s', async (_label, run) => {
    const { finalize, calls, refresh } = setup(
      {
        'GET /api/sessions/desk-1': () => json({ finalize_automation: 'manual' }),
        'PATCH /api/sessions/desk-1': () => json({}),
      },
      state(run),
    );
    expect(await finalize.start(REMOTE, 'merge')).toEqual({
      ok: false,
      error: 'run-in-progress',
      message: 'A Finalize run is already in progress for this session.',
    });
    // Read fresh from the Hub, and no level change or start was sent.
    expect(refresh).toHaveBeenCalledWith('desk-1');
    expect(calls).toHaveLength(0);
  });

  it('serializes overlapping starts: the second cannot change the level of the first', async () => {
    let releasePost: (() => void) | null = null;
    const hub = fakeHub({
      'GET /api/sessions/desk-1': () => json({ finalize_automation: 'manual' }),
      'PATCH /api/sessions/desk-1': () => json({}),
      'POST /api/projects/agent-hub/sessions/desk-1/finalize': () =>
        json({ run_id: 'run-9', status: 'queued' }),
    });
    let current = state({ id: 'run-1', active: false, status: 'pushed', outcome: 'passed' });
    const finalize = createEditorFinalize({
      getKey: () => 'k',
      machineId: () => 'machine-1',
      refresh: async () => current,
      fetch: (async (url: string, init: RequestInit) => {
        // Hold the first start at its POST so the second overlaps it.
        if (init.method === 'POST' && !releasePost) {
          await new Promise<void>((r) => {
            releasePost = r;
          });
        }
        return hub.fetch(url, init);
      }) as unknown as typeof fetch,
      now: () => clock,
    });
    let clock = 0;

    const first = finalize.start(REMOTE, 'push');
    await vi.waitFor(() => expect(releasePost).not.toBeNull());
    // Overlapping start at another level: refused before any Hub call.
    expect(await finalize.start(REMOTE, 'merge')).toMatchObject({ error: 'run-in-progress' });
    releasePost!();
    expect(await first).toMatchObject({ ok: true });

    // Accepted, but run-9 is not in the ship state yet: still held.
    expect(await finalize.start(REMOTE, 'merge')).toMatchObject({ error: 'run-in-progress' });
    expect(hub.calls.filter((c) => c.method === 'PATCH').map((c) => c.body)).toEqual([
      { finalize_automation: 'push' },
    ]);

    // The run shows up and finishes: a new start is allowed again.
    current = state({ id: 'run-9', active: false, status: 'failed', outcome: 'failed' });
    expect(await finalize.start(REMOTE, 'merge')).toMatchObject({ ok: true });

    // Without the run ever showing up, the hold ends after START_HOLD_MS.
    current = state({ id: 'run-9', active: false, status: 'failed', outcome: 'failed' });
    expect(await finalize.start(REMOTE, 'merge')).toMatchObject({ error: 'run-in-progress' });
    clock += START_HOLD_MS;
    expect(await finalize.start(REMOTE, 'merge')).toMatchObject({ ok: true });
  });

  it('stops at a refused level change and does not start a run', async () => {
    const { finalize, calls } = setup({
      'GET /api/sessions/desk-1': () => json({ finalize_automation: 'manual' }),
      'PATCH /api/sessions/desk-1': () =>
        json(
          {
            error: 'finalize_not_allowed_in_session_mode',
            message: 'Finalize automation must be manual when a session is in Consult mode.',
          },
          400,
        ),
    });
    expect(await finalize.start(REMOTE, 'merge')).toMatchObject({
      ok: false,
      error: 'refused',
      message: 'Finalize automation must be manual when a session is in Consult mode.',
    });
    expect(calls.map((c) => c.method)).toEqual(['GET', 'PATCH']);
  });

  it('uses the Hub error code, then the status, when there is no message', async () => {
    const onlyError = setup({
      'GET /api/sessions/desk-1': () => json({ error: 'Session not found' }, 404),
    });
    expect(await onlyError.finalize.start(REMOTE, 'manual')).toEqual({
      ok: false,
      error: 'refused',
      message: 'Session not found',
      hubError: 'Session not found',
    });
    const bare = setup({
      'GET /api/sessions/desk-1': () => new Response('<html>bad gateway</html>', { status: 502 }),
    });
    expect(await bare.finalize.start(REMOTE, 'manual')).toEqual({
      ok: false,
      error: 'refused',
      message: 'The Hub answered HTTP 502 from hub.example.com.',
    });
  });

  it('reports an unreachable Hub as unavailable, not as a refusal', async () => {
    const finalize = createEditorFinalize({
      getKey: () => 'k',
      machineId: () => 'm',
      // The ship state answered, then the session read fails.
      refresh: async () => state(null),
      fetch: (async () => {
        throw new Error('ECONNREFUSED');
      }) as unknown as typeof fetch,
    });
    expect(await finalize.start(REMOTE, 'manual')).toEqual({
      ok: false,
      error: 'unavailable',
      message: 'Could not reach the Hub: ECONNREFUSED',
    });
  });
});

describe('failing closed when the Finalize state cannot be read', () => {
  const UNREADABLE = {
    ok: false,
    error: 'unavailable',
    message:
      "Could not read this session's Finalize state from the Hub, so nothing was changed. Try again.",
  };
  const unreachable = { ...state({ active: true }), hubReachable: false };

  function withRefresh(refresh: () => Promise<ShipState | null>) {
    const hub = fakeHub({
      'GET /api/sessions/desk-1': () => json({ finalize_automation: 'manual' }),
      'PATCH /api/sessions/desk-1': () => json({}),
      'POST /api/projects/agent-hub/sessions/desk-1/finalize': () =>
        json({ run_id: 'r', status: 'queued' }),
      'POST /api/projects/agent-hub/finalize/run-7/cancel': () => json({ status: 'cancelled' }),
    });
    const finalize = createEditorFinalize({
      getKey: () => 'k',
      machineId: () => 'm',
      refresh,
      fetch: hub.fetch,
    });
    return { finalize, calls: hub.calls };
  }

  it.each([
    ['no answer', async () => null],
    ['a rejected refresh', async () => Promise.reject(new Error('boom'))],
    ['an unreachable cached state', async () => unreachable],
  ] as Array<[string, () => Promise<ShipState | null>]>)(
    'start and cancel change nothing on %s',
    async (_label, refresh) => {
      const { finalize, calls } = withRefresh(refresh);
      expect(await finalize.start(REMOTE, 'merge')).toEqual(UNREADABLE);
      expect(await finalize.cancel(REMOTE)).toEqual(UNREADABLE);
      expect(calls).toHaveLength(0);
    },
  );

  it('keeps an accepted start held while the state cannot be read', async () => {
    let current: ShipState | null = state(null);
    const { finalize, calls } = withRefresh(async () => current);
    expect(await finalize.start(REMOTE, 'push')).toMatchObject({ ok: true });
    current = null;
    expect(await finalize.start(REMOTE, 'merge')).toEqual(UNREADABLE);
    // Readable again, the accepted run still not visible: still held.
    current = state(null);
    expect(await finalize.start(REMOTE, 'merge')).toMatchObject({ error: 'run-in-progress' });
    expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(1);
  });
});

describe('cancelling Finalize from the editor', () => {
  it('cancels the run in progress', async () => {
    const { finalize, calls, refresh } = setup(
      {
        'POST /api/projects/agent-hub/finalize/run-7/cancel': () =>
          json({ ok: true, status: 'cancelled' }),
      },
      state({ active: true }),
    );
    expect(await finalize.cancel(REMOTE)).toEqual({
      ok: true,
      value: { status: 'cancelled', runId: 'run-7', message: null },
    });
    expect(calls).toHaveLength(1);
    expect(refresh).toHaveBeenCalledWith('desk-1');
  });

  it('cancels a run parked at ready_to_push that is about to push on its own', async () => {
    const { finalize, calls } = setup(
      {
        'POST /api/projects/agent-hub/finalize/run-7/cancel': () =>
          json({ ok: true, status: 'cancelled' }),
      },
      state({ active: false, status: 'ready_to_push', level: 'merge' }),
    );
    expect(await finalize.cancel(REMOTE)).toMatchObject({ ok: true });
    expect(calls).toHaveLength(1);
  });

  it('says so when no run is in progress, without calling the Hub', async () => {
    for (const current of [
      state(null),
      state({ active: false, status: 'pushed' }),
      // Parked under Build: it waits for a person, nothing is in progress.
      state({ active: false, status: 'ready_to_push', level: 'manual' }),
    ]) {
      const { finalize, calls } = setup({}, current);
      expect(await finalize.cancel(REMOTE)).toMatchObject({ ok: false, error: 'no-run' });
      expect(calls).toHaveLength(0);
    }
  });

  it('passes the Hub refusal through', async () => {
    const { finalize } = setup(
      {
        'POST /api/projects/agent-hub/finalize/run-7/cancel': () =>
          json({ error: 'terminal', status: 'pushed', message: 'Run is already terminal.' }, 409),
      },
      state({ active: true }),
    );
    expect(await finalize.cancel(REMOTE)).toEqual({
      ok: false,
      error: 'refused',
      message: 'Run is already terminal.',
      hubError: 'terminal',
    });
  });
});

describe('Finalize over the editor bridge', () => {
  function bridgeWith(finalize: Parameters<typeof createEditorBridge>[0]['finalize']) {
    return createEditorBridge({
      focusPanelTab: () => true,
      loadContext: async (t) => ({ sessionId: t.sessionId, card: null, epicId: null }),
      newToken: () => 'tok',
      ...(finalize ? { finalize } : {}),
    });
  }

  it('starts for the window session and returns what the Hub said', async () => {
    const start = vi.fn(async () => ({
      ok: true as const,
      value: { status: 'queued', runId: 'r1', message: null },
    }));
    const bridge = bridgeWith({ start, cancel: vi.fn() });
    bridge.register(REMOTE);
    expect(await bridge.handle('tok', { type: 'startFinalize', level: 'review' })).toEqual({
      status: 200,
      body: { ok: true, finalize: { status: 'queued', runId: 'r1', message: null } },
    });
    expect(start).toHaveBeenCalledWith(REMOTE, 'review', null);
    await bridge.handle('tok', {
      type: 'startFinalize',
      level: 'merge',
      reviewerEngine: 'cursor-agent',
      rememberReviewerEngine: true,
    });
    expect(start).toHaveBeenLastCalledWith(REMOTE, 'merge', {
      engine: 'cursor-agent',
      remember: true,
    });
    await bridge.close();
  });

  it('returns a refusal with the Hub reason and code', async () => {
    const cancel = vi.fn(async () => ({
      ok: false as const,
      error: 'refused' as const,
      message: 'Run is already terminal.',
      hubError: 'terminal',
    }));
    const bridge = bridgeWith({ start: vi.fn(), cancel });
    bridge.register(REMOTE);
    expect(await bridge.handle('tok', { type: 'cancelFinalize' })).toEqual({
      status: 409,
      body: {
        ok: false,
        error: 'refused',
        message: 'Run is already terminal.',
        hubError: 'terminal',
      },
    });
    expect(await bridge.handle('tok', { type: 'startFinalize', level: 'nope' })).toMatchObject({
      status: 400,
      body: { error: 'bad-request' },
    });
    await bridge.close();
  });

  it('is unavailable when main has no Finalize client', async () => {
    const bridge = bridgeWith(undefined);
    bridge.register(REMOTE);
    expect(await bridge.handle('tok', { type: 'startFinalize', level: 'manual' })).toMatchObject({
      status: 503,
      body: { ok: false, error: 'unavailable' },
    });
    await bridge.close();
  });
});

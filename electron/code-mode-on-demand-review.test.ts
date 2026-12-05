import { createEditorOnDemandReview, mapReviewSummary } from './code-mode-on-demand-review.js';
import {
  createShipStateFollowers,
  mapHubShipState,
  SHIP_STATE_POLL,
} from './code-mode-ship-state.js';
import { createEditorBridge } from './code-mode-editor-bridge.js';
import {
  parseEditorBridgeRequest,
  parseShipState,
  SHIP_STATE_VERSION,
} from './code-mode-editor-protocol.js';

const TARGET = { sessionId: 's1', hubUrl: 'https://hub.example.com', projectId: 'p' };
const STARTED = Date.UTC(2026, 11, 4, 10, 0, 0);

function summary(overrides: Record<string, unknown> = {}) {
  return {
    id: 'odr-1',
    sessionId: 's1',
    status: 'running',
    verdict: null,
    startedAt: STARTED,
    endedAt: null,
    baseBranch: 'main',
    headSha: null,
    message: null,
    baseNote: null,
    ranOn: 'laptop',
    changedFileCount: null,
    partial: false,
    changesInProgress: false,
    findings: [],
    ...overrides,
  };
}

function hubOnDemand(overrides: Record<string, unknown> = {}) {
  return {
    id: 'odr-1',
    status: 'running',
    verdict: null,
    startedAt: STARTED,
    endedAt: null,
    baseBranch: 'main',
    message: null,
    ranOn: 'laptop',
    findingCount: 0,
    partial: false,
    changesInProgress: false,
    ...overrides,
  };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('protocol', () => {
  it('parses the start and cancel review requests', () => {
    expect(parseEditorBridgeRequest({ type: 'startReview' })).toEqual({
      ok: true,
      value: { type: 'startReview' },
    });
    expect(parseEditorBridgeRequest({ type: 'cancelReview' })).toEqual({
      ok: true,
      value: { type: 'cancelReview' },
    });
  });

  it('keeps send on an askAgent request only when it is true', () => {
    expect(parseEditorBridgeRequest({ type: 'askAgent', prompt: 'Fix', send: true })).toEqual({
      ok: true,
      value: { type: 'askAgent', prompt: 'Fix', send: true },
    });
    expect(parseEditorBridgeRequest({ type: 'askAgent', prompt: 'Fix', send: 'yes' })).toEqual({
      ok: true,
      value: { type: 'askAgent', prompt: 'Fix' },
    });
  });

  it('keeps the on-demand review and the on-demand marker on findings', () => {
    const parsed = parseShipState({
      version: SHIP_STATE_VERSION,
      sessionId: 's1',
      hubReachable: true,
      run: null,
      jobs: [],
      failures: [],
      findings: [
        {
          id: 'f1',
          severity: 6,
          body: 'x',
          status: 'open',
          round: null,
          replies: [],
          onDemand: true,
        },
        { id: 'f2', severity: 2, body: 'y', status: 'open', round: 1, replies: [] },
      ],
      onDemandReview: {
        id: 'odr-1',
        status: 'changes_requested',
        verdict: 'changes_requested',
        startedAt: '2026-12-04T10:00:00.000Z',
        finishedAt: '2026-12-04T10:01:00.000Z',
        baseBranch: 'main',
        message: null,
        ranOn: null,
        findingCount: 1,
        partial: true,
        changesInProgress: false,
      },
    });
    expect(parsed?.findings.map((f) => f.onDemand)).toEqual([true, undefined]);
    expect(parsed?.onDemandReview).toMatchObject({ status: 'changes_requested', partial: true });
  });

  it('leaves the field out when the state carries no on-demand review', () => {
    const parsed = parseShipState({
      version: SHIP_STATE_VERSION,
      sessionId: 's1',
      hubReachable: true,
      run: null,
      jobs: [],
      failures: [],
      findings: [],
      onDemandReview: { id: 'x', status: 'bogus' },
    });
    expect(parsed).not.toBeNull();
    expect(parsed).not.toHaveProperty('onDemandReview');
  });
});

describe('mapHubShipState', () => {
  it('maps the on-demand review and marks its findings', async () => {
    const state = await mapHubShipState(
      {
        run: null,
        jobs: [],
        failures: [],
        findings: [
          {
            id: 'f1',
            severity: 6,
            body: '**[6/10]** off by one',
            status: 'open',
            path: null,
            line: null,
            endLine: null,
            round: null,
            commit: null,
            replies: [{ id: 'r1', kind: 'reply', body: 'ok', author: 'me', createdAt: STARTED }],
            onDemand: true,
          },
        ],
        onDemandReview: hubOnDemand({
          status: 'changes_requested',
          endedAt: STARTED + 60_000,
          findingCount: 1,
        }),
      },
      { sessionId: 's1', folder: null },
    );
    expect(state.findings[0]).toMatchObject({ id: 'f1', onDemand: true, round: null });
    expect(state.findings[0].commit).toBeUndefined();
    expect(state.findings[0].replies[0]).not.toHaveProperty('outcome');
    expect(state.onDemandReview).toEqual({
      id: 'odr-1',
      status: 'changes_requested',
      verdict: null,
      startedAt: '2026-12-04T10:00:00.000Z',
      finishedAt: '2026-12-04T10:01:00.000Z',
      baseBranch: 'main',
      message: null,
      ranOn: 'laptop',
      findingCount: 1,
      partial: false,
      changesInProgress: false,
    });
  });

  it('carries the diff-only reason, and leaves it out when the Hub sends none', async () => {
    const map = (onDemandReview: unknown) =>
      mapHubShipState(
        { run: null, jobs: [], failures: [], findings: [], onDemandReview },
        { sessionId: 's1', folder: null },
      );
    expect((await map(hubOnDemand({ diffOnly: 'no_access' }))).onDemandReview?.diffOnly).toBe(
      'no_access',
    );
    expect((await map(hubOnDemand({ diffOnly: null }))).onDemandReview).not.toHaveProperty(
      'diffOnly',
    );
    expect((await map(hubOnDemand())).onDemandReview).not.toHaveProperty('diffOnly');
    const parsed = parseShipState({
      version: SHIP_STATE_VERSION,
      sessionId: 's1',
      hubReachable: true,
      run: null,
      jobs: [],
      failures: [],
      findings: [],
      onDemandReview: {
        id: 'odr-1',
        status: 'approved',
        verdict: 'approved',
        startedAt: '2026-12-04T10:00:00.000Z',
        finishedAt: null,
        baseBranch: 'main',
        message: null,
        ranOn: null,
        findingCount: 0,
        partial: false,
        changesInProgress: false,
        diffOnly: 'reads_failed',
      },
    });
    expect(parsed?.onDemandReview?.diffOnly).toBe('reads_failed');
  });

  it('polls at the active interval while an on-demand review runs', async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const followers = createShipStateFollowers({
        fetchShipState: async () => {
          calls++;
          return { run: null, jobs: [], failures: [], findings: [], onDemandReview: hubOnDemand() };
        },
        folderOf: () => null,
        push: async () => ({ ok: true }),
      });
      followers.start(TARGET);
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toBe(1);
      await vi.advanceTimersByTimeAsync(SHIP_STATE_POLL.activeMs);
      expect(calls).toBe(2);
      followers.stopAll();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('createEditorOnDemandReview', () => {
  function harness(responses: Array<Response | Error>) {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      const next = responses.shift();
      if (next instanceof Error) throw next;
      return next!;
    }) as unknown as typeof fetch;
    const refresh = vi.fn(async () => null);
    const review = createEditorOnDemandReview({
      getKey: () => 'key-1',
      refresh,
      fetch: fetchImpl,
    });
    return { review, calls, refresh };
  }

  it('starts a review on the session Hub with the held key and refreshes the ship state', async () => {
    const h = harness([jsonResponse(202, { review: summary(), alreadyRunning: false })]);
    const result = await h.review.start(TARGET);
    expect(result).toEqual({
      ok: true,
      value: { review: mapReviewSummary(summary()), alreadyRunning: false },
    });
    expect(h.calls[0].url).toBe('https://hub.example.com/api/sessions/s1/on-demand-review');
    expect(h.calls[0].init.method).toBe('POST');
    expect((h.calls[0].init.headers as Record<string, string>)['X-API-Key']).toBe('key-1');
    await new Promise((r) => setTimeout(r, 0));
    expect(h.refresh).toHaveBeenCalledWith('s1');
  });

  it('sends the picked engine and the keep choice, and maps the engines offered', async () => {
    const h = harness([
      jsonResponse(202, {
        review: { ...summary(), status: 'failed', engineChoices: ['claude-code', 'BAD ID'] },
        alreadyRunning: false,
      }),
    ]);
    const result = await h.review.start(TARGET, { engine: 'claude-code', rememberEngine: true });
    expect(JSON.parse(String(h.calls[0].init.body))).toEqual({
      engine: 'claude-code',
      rememberEngine: true,
    });
    expect(result.ok && result.value.review.engineChoices).toEqual(['claude-code']);
  });

  it('returns the running review when one is already running', async () => {
    const h = harness([jsonResponse(202, { review: summary(), alreadyRunning: true })]);
    const result = await h.review.start(TARGET);
    expect(result.ok && result.value.alreadyRunning).toBe(true);
  });

  it("passes the Hub's refusal through word for word", async () => {
    const h = harness([
      jsonResponse(409, {
        error: 'finalize_reviewing',
        message: 'Finalize is reviewing this session right now.',
      }),
    ]);
    expect(await h.review.start(TARGET)).toEqual({
      ok: false,
      error: 'refused',
      message: 'Finalize is reviewing this session right now.',
      hubError: 'finalize_reviewing',
    });
  });

  it('says the Hub is unreachable when the request fails', async () => {
    const h = harness([new Error('connect ECONNREFUSED')]);
    const result = await h.review.start(TARGET);
    expect(result).toMatchObject({ ok: false, error: 'unavailable' });
  });

  it('cancels the running review', async () => {
    const h = harness([jsonResponse(200, { review: summary({ status: 'cancelled' }) })]);
    const result = await h.review.cancel(TARGET);
    expect(h.calls[0].url).toBe('https://hub.example.com/api/sessions/s1/on-demand-review/cancel');
    expect(result.ok && result.value.review.status).toBe('cancelled');
  });

  it('reports no-review when nothing is running', async () => {
    const h = harness([
      jsonResponse(409, { error: 'not_running', message: 'No on-demand review is running.' }),
    ]);
    expect(await h.review.cancel(TARGET)).toEqual({
      ok: false,
      error: 'no-review',
      message: 'No on-demand review is running.',
    });
  });

  it('counts the findings the Hub listed', () => {
    expect(
      mapReviewSummary(
        summary({
          status: 'changes_requested',
          findings: [{ id: 'a' }, { id: 'b' }],
        }),
      )?.findingCount,
    ).toBe(2);
  });

  it('keeps why the review read only the diff, and nothing from older Hubs', () => {
    expect(mapReviewSummary(summary({ diffOnly: 'reads_failed' }))?.diffOnly).toBe('reads_failed');
    expect(mapReviewSummary(summary({ diffOnly: null }))).not.toHaveProperty('diffOnly');
    expect(mapReviewSummary(summary())).not.toHaveProperty('diffOnly');
    expect(mapReviewSummary(summary({ diffOnly: 'bogus' }))).not.toHaveProperty('diffOnly');
  });
});

describe('editor bridge', () => {
  it('routes start and cancel to main and maps refusals to 409', async () => {
    const review = mapReviewSummary(summary())!;
    const start = vi.fn(async () => ({
      ok: true as const,
      value: { review, alreadyRunning: true },
    }));
    const cancel = vi.fn(async () => ({
      ok: false as const,
      error: 'no-review' as const,
      message: 'No on-demand review is running.',
    }));
    const bridge = createEditorBridge({
      focusPanelTab: () => true,
      loadContext: async (t) => ({ sessionId: t.sessionId, card: null, epicId: null }),
      newToken: () => 'token-1',
      onDemandReview: { start, cancel },
    });
    bridge.register(TARGET);
    try {
      expect(await bridge.handle('token-1', { type: 'startReview' })).toEqual({
        status: 200,
        body: { ok: true, review, alreadyRunning: true },
      });
      expect(start).toHaveBeenCalledWith(TARGET);
      expect(await bridge.handle('token-1', { type: 'cancelReview' })).toEqual({
        status: 409,
        body: { ok: false, error: 'no-review', message: 'No on-demand review is running.' },
      });
    } finally {
      await bridge.close();
    }
  });
});

describe('reviewing against a chosen branch', () => {
  function harnessFor(responses: Array<Response | Error>) {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      const next = responses.shift();
      if (next instanceof Error) throw next;
      return next!;
    });
    const review = createEditorOnDemandReview({
      getKey: () => 'key-1',
      refresh: vi.fn(async () => null),
      fetch: fetchImpl as unknown as typeof fetch,
    });
    return { review, calls };
  }

  it('parses the base branch and the branch list request', () => {
    expect(parseEditorBridgeRequest({ type: 'startReview', baseBranch: 'release/2.3' })).toEqual({
      ok: true,
      value: { type: 'startReview', baseBranch: 'release/2.3' },
    });
    expect(parseEditorBridgeRequest({ type: 'startReview', baseBranch: null })).toEqual({
      ok: true,
      value: { type: 'startReview', baseBranch: null },
    });
    expect(parseEditorBridgeRequest({ type: 'startReview', baseBranch: 7 }).ok).toBe(false);
    expect(parseEditorBridgeRequest({ type: 'reviewBranches', query: 'rel' })).toEqual({
      ok: true,
      value: { type: 'reviewBranches', query: 'rel' },
    });
  });

  it('sends the branch, and null for the project default', async () => {
    const h = harnessFor([
      jsonResponse(202, { review: summary({ baseBranch: 'release/2.3', baseSource: 'remote' }) }),
      jsonResponse(202, { review: summary() }),
    ]);
    const first = await h.review.start(TARGET, { baseBranch: 'release/2.3' });
    expect(JSON.parse(String(h.calls[0].init.body))).toEqual({ baseBranch: 'release/2.3' });
    expect(first.ok && first.value.review).toMatchObject({
      baseBranch: 'release/2.3',
      baseSource: 'remote',
    });
    await h.review.start(TARGET, { baseBranch: null });
    expect(JSON.parse(String(h.calls[1].init.body))).toEqual({ baseBranch: null });
  });

  it('refuses an unsafe branch name without calling the Hub', async () => {
    const h = harnessFor([]);
    const result = await h.review.start(TARGET, { baseBranch: '--upload-pack=x' });
    expect(result).toMatchObject({ ok: false, error: 'refused' });
    expect(h.calls).toEqual([]);
  });

  it('reads the branch list and drops unsafe names', async () => {
    const h = harnessFor([
      jsonResponse(200, {
        supported: true,
        message: null,
        defaultBranch: 'main',
        baseChoice: 'release/2.3',
        branches: [
          { name: 'release/2.3', remote: true, remotes: ['upstream', '-x'], remembered: true },
          { name: '-evil', local: true },
          { name: 'main', local: true, remote: true, isDefault: true },
        ],
      }),
    ]);
    const result = await h.review.branches(TARGET, 'r e');
    expect(h.calls[0].url).toBe(
      'https://hub.example.com/api/sessions/s1/on-demand-review/branches?q=r%20e',
    );
    expect(h.calls[0].init.method).toBe('GET');
    expect(result.ok && result.value.branches.map((b) => b.name)).toEqual(['release/2.3', 'main']);
    expect(result.ok && result.value.baseChoice).toBe('release/2.3');
    expect(result.ok && result.value.branches[0].remotes).toEqual(['upstream']);
  });

  it('routes the branch list and the base branch through the bridge', async () => {
    const review = mapReviewSummary(summary())!;
    const start = vi.fn(async () => ({
      ok: true as const,
      value: { review, alreadyRunning: false },
    }));
    const list = {
      supported: true,
      message: null,
      defaultBranch: 'main',
      baseChoice: null,
      branches: [],
    };
    const branches = vi.fn(async () => ({ ok: true as const, value: list }));
    const bridge = createEditorBridge({
      focusPanelTab: () => true,
      loadContext: async (t) => ({ sessionId: t.sessionId, card: null, epicId: null }),
      newToken: () => 'token-1',
      onDemandReview: { start, cancel: vi.fn(), branches },
    });
    bridge.register(TARGET);
    try {
      expect(await bridge.handle('token-1', { type: 'reviewBranches', query: 'rel' })).toEqual({
        status: 200,
        body: { ok: true, branches: list },
      });
      expect(branches).toHaveBeenCalledWith(TARGET, 'rel');
      await bridge.handle('token-1', { type: 'startReview', baseBranch: 'release/2.3' });
      expect(start).toHaveBeenCalledWith(TARGET, { baseBranch: 'release/2.3' });
    } finally {
      await bridge.close();
    }
  });
});

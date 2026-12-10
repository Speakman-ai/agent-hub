import type * as vscode from 'vscode';
import {
  SHIP_STATE_VERSION,
  type EditorBridgeRequest,
  type EditorBridgeResponse,
  type ShipRun,
  type ShipState,
} from '../../code-mode-editor-protocol.js';
import { memento, mockState, resetVscodeMock, window } from '../test/vscode-mock.js';
import type { BridgeSend } from './bridge-client.js';
import { FINALIZE_COMMAND, registerFinalize, STARTING_TIMEOUT_MS } from './finalize.js';
import { MERGED_SHOW_MS } from './finalize-status.js';
import { createShipStateStore } from './ship-state.js';

function run(overrides: Partial<ShipRun> = {}): ShipRun {
  return {
    id: 'run-1',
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
    ...overrides,
  };
}

function state(r: ShipRun | null): ShipState {
  return {
    version: SHIP_STATE_VERSION,
    sessionId: 's1',
    hubReachable: true,
    run: r,
    jobs: [],
    failures: [],
    findings: [],
  };
}

const PUSHED = run({
  status: 'pushed',
  phase: 'push',
  active: false,
  outcome: 'passed',
  finishedAt: '2026-12-04T10:09:00.000Z',
  prUrl: 'https://github.com/o/r/pull/12',
});

type Reply = (msg: EditorBridgeRequest) => EditorBridgeResponse;

function harness(
  opts: { reply?: Reply; send?: null; workspaceState?: ReturnType<typeof memento> } = {},
) {
  const sent: EditorBridgeRequest[] = [];
  const reply: Reply =
    opts.reply ??
    ((msg) =>
      msg.type === 'context'
        ? {
            ok: true,
            context: { sessionId: 's1', card: null, epicId: null, finalizeLevel: 'push' },
          }
        : msg.type === 'startFinalize'
          ? { ok: true, finalize: { status: 'queued', runId: 'run-2', message: null } }
          : { ok: true });
  const send: BridgeSend | null =
    opts.send === null
      ? null
      : vi.fn(async (msg: EditorBridgeRequest) => {
          sent.push(msg);
          return reply(msg);
        });
  const focusChat = vi.fn(async () => {});
  const shipState = createShipStateStore();
  const ctx = {
    subscriptions: [] as Array<{ dispose(): unknown }>,
    workspaceState: opts.workspaceState ?? memento(),
  };
  registerFinalize(ctx as unknown as vscode.ExtensionContext, { send, shipState, focusChat });
  const item = mockState.statusItems.find((i) => i.id === 'agentHub.finalize')!;
  const runCommand = () => mockState.commands.get(FINALIZE_COMMAND)!() as Promise<void>;
  return { sent, focusChat, shipState, ctx, item, runCommand };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => resetVscodeMock());

describe('Finalize status bar item', () => {
  it('keeps the Finalize command without a duplicate editor status item', () => {
    const { item } = harness();
    expect(item).toMatchObject({
      alignment: 1,
      priority: 99,
      text: '$(rocket) Finalize',
      command: FINALIZE_COMMAND,
      visible: false,
      backgroundColor: undefined,
    });
  });

  it('follows the run, opens the panel when clicked, and uses the error color on failure', () => {
    const { item, shipState } = harness();
    shipState.set(state(run()));
    expect(item.text).toBe('$(sync~spin) Finalize: checks');
    expect(item.command).toBe('agentHub.focusChat');
    shipState.set(
      state(run({ status: 'failed', active: false, outcome: 'failed', finishedAt: 'x' })),
    );
    expect(item.text).toBe('$(error) Finalize failed: checks');
    expect(item.backgroundColor).toEqual({ id: 'statusBarItem.errorBackground' });
    shipState.set(
      state(run({ status: 'disputed', phase: 'review', active: false, outcome: 'disputed' })),
    );
    expect(item.backgroundColor).toEqual({ id: 'statusBarItem.warningBackground' });
    shipState.set(state(PUSHED));
    expect(item.text).toBe('$(check) Finalize: PR #12 open');
    expect(item.backgroundColor).toBeUndefined();
  });

  it('goes from waiting to merge to merged, then back to idle, with one notification at the end', async () => {
    vi.useFakeTimers();
    try {
      const now = Date.UTC(2026, 11, 4, 10, 10, 0);
      vi.setSystemTime(now);
      const { item, shipState } = harness();
      const merging = (prMerge: ShipRun['prMerge']) =>
        state({ ...PUSHED, prUrl: null, pushedLevel: 'merge', prMerge });
      shipState.set(state(run()));
      shipState.set(merging({ state: 'open', number: 12, at: null, refusal: null }));
      expect(item.text).toBe('$(git-merge) Finalize: waiting to merge PR #12');
      expect(item.backgroundColor).toBeUndefined();
      await vi.advanceTimersByTimeAsync(0);
      expect(window.showInformationMessage).not.toHaveBeenCalled();

      shipState.set(
        merging({ state: 'merged', number: 12, at: new Date(now).toISOString(), refusal: null }),
      );
      expect(item.text).toBe('$(check) Finalize: PR #12 merged');
      await vi.advanceTimersByTimeAsync(0);
      expect(window.showInformationMessage).toHaveBeenCalledTimes(1);
      expect(window.showInformationMessage).toHaveBeenCalledWith(
        'Agent Hub: PR #12 merged.',
        'View in panel',
      );
      await vi.advanceTimersByTimeAsync(MERGED_SHOW_MS + 100);
      expect(item.text).toBe('$(rocket) Finalize');
      expect(item.command).toBe(FINALIZE_COMMAND);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows "merged" when the merge is learned long after it happened', async () => {
    vi.useFakeTimers();
    try {
      const now = Date.UTC(2026, 11, 4, 12, 0, 0);
      vi.setSystemTime(now);
      const { item, shipState } = harness();
      const merging = (prMerge: ShipRun['prMerge']) =>
        state({ ...PUSHED, prUrl: null, pushedLevel: 'merge', prMerge });
      shipState.set(state(run()));
      shipState.set(merging({ state: 'pending', number: 12, at: null, refusal: null }));
      expect(item.text).toBe('$(git-merge) Finalize: waiting to merge PR #12');
      await vi.advanceTimersByTimeAsync(3 * 60_000);
      // GitHub reports a merge that happened three minutes ago.
      shipState.set(
        merging({
          state: 'merged',
          number: 12,
          at: new Date(now).toISOString(),
          refusal: null,
        }),
      );
      expect(item.text).toBe('$(check) Finalize: PR #12 merged');
      await vi.advanceTimersByTimeAsync(MERGED_SHOW_MS - 1_000);
      expect(item.text).toBe('$(check) Finalize: PR #12 merged');
      await vi.advanceTimersByTimeAsync(2_000);
      expect(item.text).toBe('$(rocket) Finalize');
      expect(window.showInformationMessage).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows a refused merge and a closed PR in the error color', () => {
    const { item, shipState } = harness();
    const merging = (prMerge: ShipRun['prMerge']) =>
      state({ ...PUSHED, pushedLevel: 'merge', prMerge });
    shipState.set(merging({ state: 'open', number: 12, at: null, refusal: 'checks failed' }));
    expect(item.text).toBe('$(error) Finalize: merge refused, PR #12');
    expect(item.backgroundColor).toEqual({ id: 'statusBarItem.errorBackground' });
    shipState.set(merging({ state: 'closed', number: 12, at: null, refusal: null }));
    expect(item.text).toBe('$(error) Finalize: PR #12 closed');
    expect(item.backgroundColor).toEqual({ id: 'statusBarItem.errorBackground' });
  });

  it('stays hidden when the editor is not connected to a session', () => {
    const { item } = harness({ send: null });
    expect(item.visible).toBe(false);
  });
});

describe('Agent Hub: Finalize command', () => {
  it("offers the Hub's levels with the session's level first, then starts at the pick", async () => {
    const { sent, item, runCommand } = harness();
    mockState.quickPickAnswer = { label: 'Auto Merge', level: 'merge' };
    await runCommand();
    const [items, options] = window.showQuickPick.mock.calls[0] as [
      Array<{ label: string; description?: string }>,
      { title: string },
    ];
    expect(items.map((i) => i.label)).toEqual([
      'Build and Push',
      'Build',
      'Build and Review',
      'Auto Merge',
    ]);
    expect(items[0].description).toBe('current level');
    expect(options.title).toBe('Agent Hub: Finalize');
    expect(sent).toEqual([{ type: 'context' }, { type: 'startFinalize', level: 'merge' }]);
    expect(item.text).toBe('$(sync~spin) Finalize: starting');
  });

  it('does nothing when the pick is dismissed', async () => {
    const { sent, runCommand } = harness();
    await runCommand();
    expect(sent).toEqual([{ type: 'context' }]);
  });

  it("shows the Hub's refusal with an action to open the panel", async () => {
    const message = 'A Finalize run is already in flight for this branch + head SHA.';
    const { focusChat, item, runCommand } = harness({
      reply: (msg) =>
        msg.type === 'startFinalize'
          ? { ok: false, error: 'refused', message, hubError: 'in_flight' }
          : { ok: true },
    });
    mockState.quickPickAnswer = { level: 'manual' };
    mockState.answers.push('Open panel');
    await runCommand();
    expect(window.showErrorMessage).toHaveBeenCalledWith(
      `Agent Hub: Finalize did not start. ${message}`,
      'Open panel',
    );
    expect(focusChat).toHaveBeenCalled();
    expect(item.text).toBe('$(rocket) Finalize');
  });

  it('shows the hand-off message for a desktop-run session', async () => {
    const message = 'Handing this session off to the Hub: Laptop is pushing its branch.';
    const { item, runCommand } = harness({
      reply: (msg) =>
        msg.type === 'startFinalize'
          ? { ok: true, finalize: { status: 'handing_off', runId: null, message } }
          : { ok: true },
    });
    mockState.quickPickAnswer = { level: 'push' };
    await runCommand();
    expect(window.showInformationMessage).toHaveBeenCalledWith(`Agent Hub: ${message}`);
    expect(item.text).toBe('$(sync~spin) Finalize: handing off');
  });

  it('drops "starting" when the new run shows up, or after a while', async () => {
    vi.useFakeTimers();
    try {
      const a = harness();
      a.shipState.set(state(PUSHED));
      mockState.quickPickAnswer = { level: 'push' };
      await a.runCommand();
      expect(a.item.text).toBe('$(sync~spin) Finalize: starting');
      a.shipState.set(state(run({ id: 'run-2', status: 'queued', phase: null })));
      expect(a.item.text).toBe('$(sync~spin) Finalize: queued');

      resetVscodeMock();
      const b = harness();
      mockState.quickPickAnswer = { level: 'push' };
      await b.runCommand();
      expect(b.item.text).toBe('$(sync~spin) Finalize: starting');
      vi.advanceTimersByTime(STARTING_TIMEOUT_MS);
      expect(b.item.text).toBe('$(rocket) Finalize');
    } finally {
      vi.useRealTimers();
    }
  });

  it('notifies once for a new run whose final state arrives before the start reply', async () => {
    const done = run({
      id: 'run-2',
      status: 'failed',
      phase: 'rebase',
      active: false,
      outcome: 'failed',
      failureReason: 'merge conflict',
    });
    let shipStateRef: ReturnType<typeof createShipStateStore> | null = null;
    const h = harness({
      reply: (msg) => {
        if (msg.type === 'startFinalize') {
          // Main's refresh pushes the finished run before the reply lands.
          shipStateRef!.set(state(done));
          return { ok: true, finalize: { status: 'queued', runId: 'run-2', message: null } };
        }
        return { ok: true };
      },
    });
    shipStateRef = h.shipState;
    h.shipState.set(state(PUSHED));
    mockState.quickPickAnswer = { level: 'push' };
    await h.runCommand();
    await flush();
    expect(window.showErrorMessage).toHaveBeenCalledTimes(1);
    expect(window.showErrorMessage).toHaveBeenCalledWith(
      'Agent Hub: Finalize failed in rebase: merge conflict',
      'View details',
    );
    expect(h.item.text).toBe('$(error) Finalize failed: rebase');
    // Later replays of the same state stay quiet.
    h.shipState.set(state({ ...done, failureReason: 'merge conflict ' }));
    h.shipState.set(state(done));
    await flush();
    expect(window.showErrorMessage).toHaveBeenCalledTimes(1);
  });

  it('offers View progress and Cancel run instead of a second start while a run is active', async () => {
    const { sent, shipState, focusChat, runCommand } = harness();
    shipState.set(state(run({ status: 'reviewing', phase: 'review' })));
    mockState.answers.push('View progress');
    await runCommand();
    expect(window.showInformationMessage).toHaveBeenCalledWith(
      'Agent Hub: Finalize is already running (review).',
      'View progress',
      'Cancel run',
    );
    expect(focusChat).toHaveBeenCalled();
    expect(window.showQuickPick).not.toHaveBeenCalled();

    mockState.answers.push('Cancel run');
    await runCommand();
    expect(sent).toEqual([{ type: 'cancelFinalize' }]);
  });

  it.each(['push', 'merge'])(
    'treats a run parked at ready_to_push under %s as in progress: no level pick, no start',
    async (level) => {
      const { sent, shipState, runCommand } = harness();
      shipState.set(state(run({ status: 'ready_to_push', active: false, level })));
      mockState.answers.push('Cancel run');
      await runCommand();
      expect(window.showInformationMessage).toHaveBeenCalledWith(
        'Agent Hub: Finalize is already running (push).',
        'View progress',
        'Cancel run',
      );
      expect(window.showQuickPick).not.toHaveBeenCalled();
      expect(sent).toEqual([{ type: 'cancelFinalize' }]);
    },
  );

  it('offers a new start for a run parked at ready_to_push under Build', async () => {
    const { sent, shipState, runCommand } = harness();
    shipState.set(state(run({ status: 'ready_to_push', active: false, level: 'manual' })));
    mockState.quickPickAnswer = { level: 'manual' };
    await runCommand();
    expect(window.showQuickPick).toHaveBeenCalled();
    expect(sent).toEqual([{ type: 'context' }, { type: 'startFinalize', level: 'manual' }]);
  });

  it('sends no start when a run begins while the level picker is open', async () => {
    const { sent, shipState, runCommand } = harness();
    window.showQuickPick.mockImplementationOnce(async () => {
      // The panel or automation starts a run while the user is choosing.
      shipState.set(state(run({ status: 'reviewing', phase: 'review' })));
      return { label: 'Auto Merge', level: 'merge' };
    });
    await runCommand();
    expect(sent).toEqual([{ type: 'context' }]);
    expect(window.showInformationMessage).toHaveBeenCalledWith(
      'Agent Hub: Finalize is already running (review).',
      'View progress',
      'Cancel run',
    );
  });

  it('treats its own start in flight, then accepted, as in progress', async () => {
    let answer: ((r: EditorBridgeResponse) => void) | null = null;
    const { sent, shipState, runCommand } = harness({
      reply: (msg) =>
        (msg.type === 'startFinalize'
          ? new Promise<EditorBridgeResponse>((resolve) => {
              answer = resolve;
            })
          : { ok: true }) as EditorBridgeResponse,
    });
    mockState.quickPickAnswer = { level: 'push' };
    const first = runCommand();
    await flush();
    expect(answer).not.toBeNull();

    // A second invocation while the first start is still being sent.
    mockState.quickPickAnswer = { level: 'merge' };
    await runCommand();
    expect(window.showQuickPick).toHaveBeenCalledTimes(1);
    expect(window.showInformationMessage).toHaveBeenLastCalledWith(
      'Agent Hub: Finalize is already running.',
      'View progress',
    );

    answer!({ ok: true, finalize: { status: 'queued', runId: 'run-2', message: null } });
    await first;
    // Accepted, but the run is not in the state yet: still no second start.
    await runCommand();
    expect(sent.filter((m) => m.type === 'startFinalize')).toEqual([
      { type: 'startFinalize', level: 'push' },
    ]);

    // Once the new run shows up, the normal in-progress rule takes over.
    shipState.set(state(run({ id: 'run-2', status: 'queued', phase: null })));
    await runCommand();
    expect(window.showInformationMessage).toHaveBeenLastCalledWith(
      'Agent Hub: Finalize is already running (queued).',
      'View progress',
      'Cancel run',
    );
  });

  it('offers progress instead of an error when main finds a run in progress', async () => {
    const { item, runCommand } = harness({
      reply: (msg) =>
        msg.type === 'startFinalize'
          ? {
              ok: false,
              error: 'run-in-progress',
              message: 'A Finalize run is already in progress for this session.',
            }
          : { ok: true },
    });
    mockState.quickPickAnswer = { level: 'merge' };
    await runCommand();
    expect(window.showErrorMessage).not.toHaveBeenCalled();
    expect(window.showInformationMessage).toHaveBeenCalledWith(
      'Agent Hub: Finalize is already running.',
      'View progress',
    );
    expect(item.text).toBe('$(rocket) Finalize');
  });

  it("shows the Hub's reason when a cancel is refused", async () => {
    const { shipState, runCommand } = harness({
      reply: () => ({ ok: false, error: 'refused', message: 'Run is already terminal.' }),
    });
    shipState.set(state(run()));
    mockState.answers.push('Cancel run');
    await runCommand();
    expect(window.showErrorMessage).toHaveBeenCalledWith(
      'Agent Hub: Finalize was not cancelled. Run is already terminal.',
      'Open panel',
    );
  });

  it('warns when the editor is not connected', async () => {
    const { runCommand } = harness({ send: null });
    await runCommand();
    expect(window.showWarningMessage).toHaveBeenCalledWith(
      'Agent Hub: this editor is not connected to an Agent Hub session.',
    );
  });
});

describe('Finalize completion notification', () => {
  it('offers the PR link on success and opens it in the browser', async () => {
    const { shipState } = harness();
    shipState.set(state(run()));
    mockState.answers.push('Open PR');
    shipState.set(state(PUSHED));
    await flush();
    expect(window.showInformationMessage).toHaveBeenCalledWith(
      'Agent Hub: Finalize pushed PR #12.',
      'Open PR',
    );
    expect(mockState.opened).toEqual(['https://github.com/o/r/pull/12']);
  });

  it('names the failing phase with an action to view details in the panel', async () => {
    const { shipState, focusChat } = harness();
    shipState.set(state(run({ status: 'reviewing', phase: 'review' })));
    mockState.answers.push('View details');
    shipState.set(
      state(
        run({
          status: 'failed',
          phase: 'review',
          active: false,
          outcome: 'failed',
          failureReason: 'reviewer timed out',
        }),
      ),
    );
    await flush();
    expect(window.showErrorMessage).toHaveBeenCalledWith(
      'Agent Hub: Finalize failed in review: reviewer timed out',
      'View details',
    );
    expect(focusChat).toHaveBeenCalled();
  });

  it('fires once per run across a reload, and never for a run finished before the window opened', async () => {
    const workspaceState = memento();
    const first = harness({ workspaceState });
    first.shipState.set(state(run()));
    for (const d of first.ctx.subscriptions) d.dispose();

    // Reload mid-run: the run finishes while the extension host restarts.
    resetVscodeMock();
    const reloaded = harness({ workspaceState });
    reloaded.shipState.set(state(PUSHED));
    await flush();
    expect(window.showInformationMessage).toHaveBeenCalledTimes(1);

    resetVscodeMock();
    const again = harness({ workspaceState });
    again.shipState.set(state(PUSHED));
    await flush();
    expect(window.showInformationMessage).not.toHaveBeenCalled();

    // A new window has its own workspace, so an old result stays quiet.
    resetVscodeMock();
    const fresh = harness();
    fresh.shipState.set(state(PUSHED));
    await flush();
    expect(window.showInformationMessage).not.toHaveBeenCalled();
  });
});

describe('Finalize after a machine review could not start its engine', () => {
  const failed = (engineChoices: string[]) =>
    run({
      status: 'failed',
      phase: 'review',
      active: false,
      outcome: 'failed',
      finishedAt: '2026-12-04T10:09:00.000Z',
      ranOn: 'Ryans-MBP',
      reviewEngine: {
        machine: 'Ryans-MBP',
        engine: 'codex-cli',
        engineChoices,
        message: 'Codex could not start on Ryans-MBP.',
      },
    });

  it('offers the engines, then restarts Finalize at the current level with the pick', async () => {
    const { item, shipState, sent, runCommand } = harness();
    shipState.set(state(failed(['claude-code'])));
    expect(item.command).toBe(FINALIZE_COMMAND);
    window.showQuickPick.mockImplementationOnce(
      async (items: unknown[]) => (items as Array<{ engine: string | null }>)[0],
    );
    await runCommand();
    // One pick: the review runs on the Hub, so there is no machine setting to keep.
    expect(window.showQuickPick).toHaveBeenCalledTimes(1);
    expect(sent.find((m) => m.type === 'startFinalize')).toEqual({
      type: 'startFinalize',
      level: 'push',
      reviewerEngine: 'claude-code',
      rememberReviewerEngine: false,
    });
  });

  it('runs Finalize as before when the person keeps the reviewer engine', async () => {
    const { shipState, sent, runCommand } = harness();
    shipState.set(state(failed(['claude-code'])));
    window.showQuickPick
      .mockImplementationOnce(async (items: unknown[]) =>
        (items as Array<{ engine: string | null }>).at(-1),
      )
      .mockImplementationOnce(async () => ({ level: 'review' }));
    await runCommand();
    expect(sent.find((m) => m.type === 'startFinalize')).toEqual({
      type: 'startFinalize',
      level: 'review',
    });
  });

  it('starts nothing when the engine pick is dismissed', async () => {
    const { shipState, sent, runCommand } = harness();
    shipState.set(state(failed(['claude-code'])));
    await runCommand();
    expect(sent.some((m) => m.type === 'startFinalize')).toBe(false);
  });
});

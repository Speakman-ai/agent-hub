import type * as vscode from 'vscode';
import {
  SHIP_STATE_VERSION,
  type EditorBridgeRequest,
  type EditorBridgeResponse,
  type ShipOnDemandReview,
  type ShipState,
} from '../../code-mode-editor-protocol.js';
import { mockState, resetVscodeMock, window } from '../test/vscode-mock.js';
import type { BridgeSend } from './bridge-client.js';
import {
  elapsedText,
  REVIEW_CHANGES_COMMANDS,
  registerReviewChanges,
  reviewSummary,
} from './review-changes.js';
import { REVIEW_COMMANDS } from './review-threads.js';
import { createShipStateStore } from './ship-state.js';

const STARTED = Date.UTC(2026, 11, 4, 10, 0, 0);

function review(over: Partial<ShipOnDemandReview> = {}): ShipOnDemandReview {
  return {
    id: 'odr-1',
    status: 'running',
    verdict: null,
    startedAt: new Date(STARTED).toISOString(),
    finishedAt: null,
    baseBranch: 'main',
    message: null,
    ranOn: 'laptop',
    findingCount: 0,
    partial: false,
    changesInProgress: false,
    ...over,
  };
}

function state(r: ShipOnDemandReview | null): ShipState {
  return {
    version: SHIP_STATE_VERSION,
    sessionId: 's1',
    hubReachable: true,
    run: null,
    jobs: [],
    failures: [],
    findings: [],
    ...(r ? { onDemandReview: r } : {}),
  };
}

type Reply = (msg: EditorBridgeRequest) => EditorBridgeResponse;

function harness(opts: { reply?: Reply; send?: null; now?: number } = {}) {
  const sent: EditorBridgeRequest[] = [];
  const reply: Reply =
    opts.reply ??
    ((msg) =>
      msg.type === 'startReview'
        ? { ok: true, review: review() }
        : msg.type === 'cancelReview'
          ? { ok: true, review: review({ status: 'cancelled' }) }
          : { ok: true });
  const send: BridgeSend | null =
    opts.send === null
      ? null
      : vi.fn(async (msg: EditorBridgeRequest) => {
          sent.push(msg);
          return reply(msg);
        });
  const shipState = createShipStateStore();
  const ctx = { subscriptions: [] as Array<{ dispose(): unknown }> };
  registerReviewChanges(ctx as unknown as vscode.ExtensionContext, {
    send,
    shipState,
    now: () => opts.now ?? STARTED + 42_000,
  });
  const item = mockState.statusItems.find((i) => i.id === 'agentHub.review')!;
  const run = (id: string) => mockState.commands.get(id)!() as Promise<void>;
  const dispose = () => ctx.subscriptions.forEach((d) => d.dispose());
  return { sent, shipState, item, run, dispose };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => resetVscodeMock());

describe('helpers', () => {
  it('formats elapsed time', () => {
    expect(elapsedText(42_000)).toBe('0:42');
    expect(elapsedText(61_000)).toBe('1:01');
    expect(elapsedText(3_723_000)).toBe('1:02:03');
  });

  it('sums up each final status', () => {
    expect(reviewSummary(review())).toBeNull();
    expect(reviewSummary(review({ status: 'approved' }))).toBe(
      'On-demand review approved. No findings.',
    );
    expect(reviewSummary(review({ status: 'changes_requested', findingCount: 3 }))).toBe(
      'On-demand review: 3 findings.',
    );
    expect(
      reviewSummary(review({ status: 'no_changes', message: 'Nothing to review: no changes.' })),
    ).toBe('Nothing to review: no changes.');
    expect(reviewSummary(review({ status: 'failed', message: 'claude is not installed' }))).toBe(
      'On-demand review did not finish: claude is not installed',
    );
    expect(reviewSummary(review({ status: 'cancelled' }))).toBe('On-demand review cancelled.');
  });
});

describe('Agent Hub: Review changes', () => {
  it('starts a review over the bridge', async () => {
    const h = harness();
    await h.run(REVIEW_CHANGES_COMMANDS.reviewChanges);
    expect(h.sent).toEqual([{ type: 'startReview' }]);
    h.dispose();
  });

  it("shows the Hub's refusal", async () => {
    const h = harness({
      reply: () => ({
        ok: false,
        error: 'refused',
        message: 'Finalize is reviewing this session right now.',
      }),
    });
    await h.run(REVIEW_CHANGES_COMMANDS.reviewChanges);
    expect(window.showWarningMessage).toHaveBeenCalledWith(
      'Agent Hub: Finalize is reviewing this session right now.',
    );
    h.dispose();
  });

  it('says one is already running and offers Cancel', async () => {
    const h = harness();
    h.shipState.set(state(review()));
    mockState.answers.push('Cancel review');
    await h.run(REVIEW_CHANGES_COMMANDS.reviewChanges);
    expect(window.showInformationMessage).toHaveBeenCalledWith(
      'Agent Hub: an on-demand review is already running for this session.',
      'Cancel review',
    );
    expect(h.sent).toEqual([{ type: 'cancelReview' }]);
    h.dispose();
  });

  it('warns when the editor is not connected', async () => {
    const h = harness({ send: null });
    await h.run(REVIEW_CHANGES_COMMANDS.reviewChanges);
    expect(window.showWarningMessage).toHaveBeenCalledWith(
      'Agent Hub: this editor is not connected to an Agent Hub session.',
    );
    h.dispose();
  });
});

describe('Review with another engine', () => {
  it('offers the engines that can start, and reruns with the pick saved for the machine', async () => {
    const h = harness();
    h.shipState.set(state(review()));
    mockState.answers.push('Review with another engine');
    window.showQuickPick
      .mockImplementationOnce(async (items: unknown[]) => (items as Array<{ id: string }>)[0])
      .mockImplementationOnce(async (items: unknown[]) => (items as Array<{ keep: boolean }>)[1]);
    h.shipState.set(
      state(
        review({
          status: 'failed',
          message:
            'Codex could not start on laptop. Its install looks incomplete. Reinstall the Codex CLI on that computer, or review with another engine.',
          engineChoices: ['claude-code'],
        }),
      ),
    );
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    expect(window.showWarningMessage).toHaveBeenCalledTimes(1);
    expect(window.showWarningMessage).toHaveBeenCalledWith(
      'Agent Hub: On-demand review did not finish: Codex could not start on laptop. Its install looks incomplete. Reinstall the Codex CLI on that computer, or review with another engine.',
      'Review with another engine',
    );
    expect(window.showQuickPick).toHaveBeenNthCalledWith(
      1,
      [{ label: 'Claude Code', id: 'claude-code' }],
      {
        placeHolder: 'Review with which engine?',
      },
    );
    expect(h.sent).toEqual([{ type: 'startReview', engine: 'claude-code', rememberEngine: true }]);
    h.dispose();
  });

  it('offers nothing extra for an ordinary failure', async () => {
    const h = harness();
    h.shipState.set(state(review()));
    h.shipState.set(state(review({ status: 'failed', message: 'boom' })));
    await flush();
    expect(window.showWarningMessage).toHaveBeenCalledWith(
      'Agent Hub: On-demand review did not finish: boom',
    );
    h.dispose();
  });
});

describe('review status bar item', () => {
  it('shows progress with elapsed time while a review runs, and cancels on click', async () => {
    const h = harness();
    expect(h.item.visible).toBe(false);
    h.shipState.set(state(review()));
    expect(h.item.visible).toBe(true);
    expect(h.item.text).toBe('$(sync~spin) Reviewing 0:42');
    expect(h.item.command).toBe(REVIEW_CHANGES_COMMANDS.cancelReview);
    await h.run(REVIEW_CHANGES_COMMANDS.cancelReview);
    expect(h.sent).toEqual([{ type: 'cancelReview' }]);
    h.shipState.set(state(review({ status: 'cancelled' })));
    expect(h.item.visible).toBe(false);
    h.dispose();
  });

  it('notifies once when a review it saw running ends, with a link to the findings', async () => {
    const h = harness();
    const showFindings = vi.fn();
    mockState.commands.set(REVIEW_COMMANDS.showFindings, showFindings);
    mockState.answers.push('Show findings');
    h.shipState.set(state(review()));
    h.shipState.set(state(review({ status: 'changes_requested', findingCount: 2 })));
    await flush();
    expect(window.showInformationMessage).toHaveBeenCalledTimes(1);
    expect(window.showInformationMessage).toHaveBeenCalledWith(
      'Agent Hub: On-demand review: 2 findings.',
      'Show findings',
    );
    expect(showFindings).toHaveBeenCalled();
    // A later state with the same finished review does not notify again.
    h.shipState.set({
      ...state(review({ status: 'changes_requested', findingCount: 2 })),
      hubReachable: false,
    });
    await flush();
    expect(window.showInformationMessage).toHaveBeenCalledTimes(1);
    h.dispose();
  });

  it('does not notify for a finished review it never saw running', async () => {
    const h = harness();
    h.shipState.set(state(review({ status: 'approved' })));
    await flush();
    expect(window.showInformationMessage).not.toHaveBeenCalled();
    h.dispose();
  });
});

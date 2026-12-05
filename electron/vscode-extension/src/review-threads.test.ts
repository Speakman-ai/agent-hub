import type * as vscode from 'vscode';
import {
  fireDocumentClose,
  fireDocumentEdit,
  fireDocumentOpen,
  mockState,
  Position,
  Range,
  resetVscodeMock,
  Uri,
  window,
  type MockCommentThread,
} from '../test/vscode-mock.js';
import type {
  EditorBridgeRequest,
  EditorBridgeResponse,
  ShipFinding,
  ShipState,
} from '../../code-mode-editor-protocol.js';
import { SHIP_STATE_VERSION } from '../../code-mode-editor-protocol.js';
import type { BridgeSend } from './bridge-client.js';
import { CHECKS_VIEW_ID, type ChecksNode } from './checks-tree.js';
import { REVIEW_COMMANDS, registerReviewFindings } from './review-threads.js';
import { createShipStateStore } from './ship-state.js';

const FOLDER = '/work/s1';
const A = `${FOLDER}/src/a.ts`;
const B = `${FOLDER}/src/b.ts`;
const lines = (n: number, prefix = 'line') =>
  Array.from({ length: n }, (_, i) => `${prefix} ${i + 1}`);

function finding(over: Partial<ShipFinding> = {}): ShipFinding {
  return {
    id: 'f1',
    severity: 7,
    body: '**[7/10]** Missing null check',
    status: 'open',
    round: 2,
    location: { path: 'src/a.ts', line: 5 },
    replies: [],
    commit: 'abcdef1',
    ...over,
  };
}

function state(findings: ShipFinding[], over: Partial<ShipState> = {}): ShipState {
  return {
    version: SHIP_STATE_VERSION,
    sessionId: 's1',
    hubReachable: true,
    run: {
      id: 'run-1',
      status: 'failed',
      phase: 'review',
      level: 'manual',
      startedAt: '2026-12-04T10:00:00.000Z',
      finishedAt: '2026-12-04T10:05:00.000Z',
      active: false,
      outcome: 'failed',
      failureReason: null,
      prUrl: null,
      reviewerVerdict: 'changes_requested',
      pushedLevel: null,
      ranOn: null,
      prMerge: null,
    },
    jobs: [],
    failures: [],
    findings,
    ...over,
  };
}

function setFile(fsPath: string, text: string): void {
  mockState.fileContents.set(fsPath, text);
  mockState.fileSizes.set(fsPath, text.length);
}

function harness(
  opts: {
    reviewed?: Record<string, string>;
    send?: BridgeSend | null;
    /** A Hub that records replies but reports no outcome, and does not weigh disputes. */
    olderHub?: boolean;
  } = {},
) {
  const requests: EditorBridgeRequest[] = [];
  let replies = 0;
  const send =
    opts.send !== undefined
      ? opts.send
      : vi.fn<BridgeSend>(async (msg): Promise<EditorBridgeResponse> => {
          requests.push(msg);
          if (msg.type === 'reviewedFile') {
            // Keyed `<commit>:<path>` for one commit, or by path for any commit.
            const text = opts.reviewed?.[`${msg.commit}:${msg.path}`] ?? opts.reviewed?.[msg.path];
            return text === undefined
              ? {
                  ok: false,
                  error: 'no-turn',
                  message: 'The reviewed commit is not in this folder.',
                }
              : { ok: true, file: { kind: 'text', text } };
          }
          if (msg.type === 'replyFinding' || msg.type === 'disputeFinding') {
            return {
              ok: true,
              reply: {
                id: `r-${++replies}`,
                kind: msg.type === 'replyFinding' ? 'reply' : 'dispute',
                body: msg.type === 'replyFinding' ? msg.body : msg.reason,
                author: 'ryan',
                createdAt: '2026-12-04T10:06:00.000Z',
                ...(opts.olderHub ? {} : { outcome: 'pending' as const }),
              },
            };
          }
          return { ok: true };
        });
  const store = createShipStateStore();
  const extContext = { subscriptions: [] as Array<{ dispose(): unknown }> };
  const review = registerReviewFindings(extContext as unknown as vscode.ExtensionContext, {
    send,
    folder: FOLDER,
    store,
  });
  const controller = mockState.commentControllers[0];
  const tree = mockState.treeViews.find((v) => v.id === CHECKS_VIEW_ID)!;
  const set = async (s: ShipState) => {
    store.set(s);
    await review.settled();
  };
  const live = () => controller.threads.filter((t) => !t.disposed);
  const command = (id: string) => mockState.commands.get(id)!;
  const treeFindings = () => {
    const [group] = tree.provider.getChildren() as ChecksNode[];
    return group ? (tree.provider.getChildren(group) as ChecksNode[]) : [];
  };
  return { send, requests, store, review, controller, tree, set, live, command, treeFindings };
}

const startLine = (t: MockCommentThread) => t.range.start.line;

beforeEach(() => {
  resetVscodeMock();
  setFile(A, lines(20).join('\n'));
  setFile(B, lines(20).join('\n'));
});

describe('review comment threads', () => {
  it('creates one thread per located finding with severity, round and the reviewer text', async () => {
    const h = harness({ reviewed: { 'src/a.ts': lines(20).join('\n') } });
    await h.set(
      state([finding(), finding({ id: 'f2', location: undefined, body: 'General note' })]),
    );

    expect(h.controller.id).toBe('agentHub.review');
    expect(h.controller.label).toBe('Agent Hub review');
    const [thread] = h.live();
    expect(h.live()).toHaveLength(1);
    expect(thread.uri.fsPath).toBe(A);
    expect(startLine(thread)).toBe(4);
    expect(thread.label).toBe('Review round 2 · severity 7/10 · open');
    expect((thread.comments[0].body as { value: string }).value).toBe(
      '**[7/10]** Missing null check',
    );
    expect(thread.comments[0].author).toEqual({ name: 'Agent Hub reviewer' });
    expect(thread.state).toBe(0); // Unresolved
    expect(thread.collapsibleState).toBe(1); // Expanded
    expect(thread.canReply).toBe(true);
  });

  it('reconciles by id: updates in place, adds, resolves settled ones and disposes removed ones', async () => {
    const h = harness();
    await h.set(state([finding(), finding({ id: 'f2', location: { path: 'src/b.ts', line: 3 } })]));
    const [first, second] = h.live();

    await h.set(
      state([
        finding({ body: 'Edited text', replies: [] }),
        finding({ id: 'f3', location: { path: 'src/b.ts', line: 9 } }),
      ]),
    );
    expect(first.disposed).toBe(false);
    expect((first.comments[0].body as { value: string }).value).toBe('Edited text');
    expect(second.disposed).toBe(true);
    expect(h.live()).toHaveLength(2);
    expect(h.controller.threads).toHaveLength(3);

    await h.set(state([finding({ body: 'Edited text', status: 'settled' })]));
    expect(first.state).toBe(1); // Resolved
    expect(first.collapsibleState).toBe(0); // Collapsed
    expect(first.label).toContain('settled');
    expect(h.live()).toEqual([first]);
  });

  it('shows disputed findings and the replies on them', async () => {
    const h = harness();
    await h.set(
      state([
        finding({
          status: 'disputed',
          replies: [
            {
              id: 'r1',
              kind: 'dispute',
              body: 'Checked upstream',
              author: 'ryan',
              createdAt: '2026-12-04T10:06:00.000Z',
            },
          ],
        }),
      ]),
    );
    const [thread] = h.live();
    expect(thread.label).toContain('disputed');
    expect(thread.comments[0].label).toBe('Disputed');
    expect(thread.comments[1]).toMatchObject({
      body: 'Checked upstream',
      author: { name: 'ryan' },
      label: 'Dispute',
    });
  });

  it('labels each reply with what the review made of it', async () => {
    const h = harness();
    const at = '2026-12-04T10:06:00.000Z';
    await h.set(
      state([
        finding({
          status: 'disputed',
          replies: [
            {
              id: 'r1',
              kind: 'dispute',
              body: 'a',
              author: 'ryan',
              createdAt: at,
              outcome: 'upheld',
            },
            { id: 'r2', kind: 'reply', body: 'b', author: 'ryan', createdAt: at, outcome: 'sent' },
            {
              id: 'r3',
              kind: 'dispute',
              body: 'c',
              author: 'ryan',
              createdAt: at,
              outcome: 'withdrawn',
            },
          ],
        }),
      ]),
    );
    const [thread] = h.live();
    expect(thread.comments.slice(1).map((c: { label?: string }) => c.label)).toEqual([
      'Dispute · reviewer upheld the finding',
      'Reply · shown to the reviewer',
      'Dispute · reviewer withdrew the finding',
    ]);
  });

  it('moves the thread with edits above it while the document is open', async () => {
    const h = harness();
    mockState.textDocuments.push({
      uri: Uri.file(A),
      isDirty: false,
      getText: () => lines(20).join('\n'),
    });
    await h.set(state([finding()]));
    const [thread] = h.live();
    expect(startLine(thread)).toBe(4);

    fireDocumentEdit(A, [
      { range: new Range(new Position(1, 0), new Position(1, 0)), text: 'a\nb\n' },
    ]);
    expect(startLine(thread)).toBe(6);
    fireDocumentEdit(A, [{ range: new Range(new Position(15, 0), new Position(17, 0)), text: '' }]);
    expect(startLine(thread)).toBe(6);
    fireDocumentEdit(A, [{ range: new Range(new Position(0, 0), new Position(3, 0)), text: '' }]);
    expect(startLine(thread)).toBe(3);
    // Edits to another file leave it alone.
    fireDocumentEdit(B, [
      { range: new Range(new Position(0, 0), new Position(0, 0)), text: '\n\n' },
    ]);
    expect(startLine(thread)).toBe(3);
    expect(h.review.spanOf('f1')).toEqual({ start: 3, end: 3 });
  });

  it('anchors through the diff from the reviewed commit to the file now', async () => {
    const reviewed = lines(20).join('\n');
    // Three lines added at the top since the reviewed commit.
    setFile(A, ['new 1', 'new 2', 'new 3', ...lines(20)].join('\n'));
    const h = harness({ reviewed: { 'src/a.ts': reviewed } });
    await h.set(state([finding()]));
    const [thread] = h.live();
    expect(startLine(thread)).toBe(7);
    expect(h.requests).toContainEqual({
      type: 'reviewedFile',
      commit: 'abcdef1',
      path: 'src/a.ts',
    });

    // Closed, edited on disk, opened again: anchored from the reviewed commit once more.
    fireDocumentClose(A);
    setFile(A, ['new 1', ...lines(20)].join('\n'));
    fireDocumentOpen(A);
    await h.review.settled();
    expect(startLine(thread)).toBe(5);
  });

  it('anchors a finding kept from an earlier round against the commit that round reviewed', async () => {
    // Round 1 reviewed 20 lines and raised line 5; the fix added three lines
    // above it before round 2 reviewed the next commit.
    const round1 = lines(20).join('\n');
    const round2 = ['fix 1', 'fix 2', 'fix 3', ...lines(20)].join('\n');
    setFile(A, round2);
    const h = harness({
      reviewed: { 'aaaaaa1:src/a.ts': round1, 'bbbbbb2:src/a.ts': round2 },
    });
    await h.set(
      state([
        finding({ status: 'settled', round: 1, commit: 'aaaaaa1' }),
        finding({
          id: 'f2',
          round: 2,
          commit: 'bbbbbb2',
          location: { path: 'src/a.ts', line: 10 },
        }),
      ]),
    );
    const [kept, latest] = h.live();
    expect(startLine(kept)).toBe(7);
    expect(startLine(latest)).toBe(9);

    // Reopened later: still placed from its own commit, not the latest round's.
    fireDocumentClose(A);
    fireDocumentOpen(A);
    await h.review.settled();
    expect(startLine(kept)).toBe(7);
    expect(h.requests).toContainEqual({
      type: 'reviewedFile',
      commit: 'aaaaaa1',
      path: 'src/a.ts',
    });
  });

  it('falls back to the original line when the finding has no commit', async () => {
    const h = harness({ reviewed: { 'src/a.ts': lines(20).join('\n') } });
    setFile(A, ['new 1', ...lines(20)].join('\n'));
    await h.set(state([finding({ commit: undefined })]));
    expect(startLine(h.live()[0])).toBe(4);
    expect(h.requests.filter((r) => r.type === 'reviewedFile')).toEqual([]);
  });

  it('falls back to the original line clamped to the file when the reviewed commit is missing', async () => {
    setFile(A, lines(8).join('\n'));
    const h = harness({ reviewed: {} });
    await h.set(state([finding({ location: { path: 'src/a.ts', line: 50 } })]));
    expect(startLine(h.live()[0])).toBe(7);
  });
});

describe('checks view', () => {
  it('lists every finding under Review findings with a badge of open ones, unplaced ones without a link', async () => {
    const h = harness();
    await h.set(
      state([
        finding(),
        finding({ id: 'f2', location: undefined, body: 'No location here', severity: 9 }),
        finding({ id: 'f3', location: { path: 'src/gone.ts', line: 2 }, body: 'File deleted' }),
        finding({ id: 'f4', status: 'settled', body: 'Done' }),
      ]),
    );
    const [group] = h.tree.provider.getChildren() as ChecksNode[];
    expect(h.tree.provider.getTreeItem(group)).toMatchObject({
      label: 'Review findings',
      description: '3 open',
    });
    expect(h.tree.badge).toEqual({ value: 3, tooltip: '3 open review findings' });
    const items = h.treeFindings().map((n) => h.tree.provider.getTreeItem(n));
    expect(items.map((i) => i.label)).toEqual([
      'No location here',
      'Missing null check',
      'File deleted',
      'Done',
    ]);
    expect(items[0].description).toBe('no location · severity 9/10 · open');
    expect(items[0].command).toBeUndefined();
    expect(items[1].description).toBe('src/a.ts:5 · severity 7/10 · open');
    expect(items[1].command).toMatchObject({ command: REVIEW_COMMANDS.reveal, arguments: ['f1'] });
    expect(items[2].description).toBe('src/gone.ts (not in this folder) · severity 7/10 · open');
    expect(items[0].contextValue).toBe('agentHubFinding online open');
    // Only the findings whose file is here get threads.
    expect(h.live().map((t) => t.uri.fsPath)).toEqual([A, A]);
  });

  it('marks the Review findings group when the review read only the diff', async () => {
    const h = harness();
    const base = state([finding()]);
    await h.set({ ...base, run: { ...base.run!, reviewerDiffOnly: 'no_access' } });
    const [group] = h.tree.provider.getChildren() as ChecksNode[];
    expect(h.tree.provider.getTreeItem(group)).toMatchObject({
      label: 'Review findings',
      description: '1 open, diff only',
      tooltip:
        'Diff-only review: the reviewer could not read the worktree, so it did not check the code around the change.',
    });
    await h.set(base);
    const [plain] = h.tree.provider.getChildren() as ChecksNode[];
    const item = h.tree.provider.getTreeItem(plain);
    expect(item.description).toBe('1 open');
    expect(item.tooltip).toBeUndefined();
  });

  it('focuses the view from Show review findings', async () => {
    const h = harness();
    await h.command(REVIEW_COMMANDS.showFindings)();
    expect(mockState.executed).toContainEqual({ id: 'agentHub.checks.focus', args: [] });
  });
});

describe('finding actions', () => {
  it('Reply records the reply on the Hub and shows it in the thread', async () => {
    const h = harness();
    await h.set(state([finding()]));
    const [thread] = h.live();
    await h.command(REVIEW_COMMANDS.reply)({ thread, text: '  On it  ' });
    expect(h.requests).toContainEqual({ type: 'replyFinding', findingId: 'f1', body: 'On it' });
    expect(thread.comments[1]).toMatchObject({ body: 'On it', author: { name: 'ryan' } });

    // The next state carries it: shown once.
    await h.set(
      state([
        finding({
          replies: [
            {
              id: 'r-1',
              kind: 'reply',
              body: 'On it',
              author: 'ryan',
              createdAt: '2026-12-04T10:06:00.000Z',
            },
          ],
        }),
      ]),
    );
    expect(thread.comments).toHaveLength(2);
  });

  it('Dispute asks for a reason and records it for the next review pass, without relaying it through the agent', async () => {
    const h = harness();
    await h.set(state([finding()]));
    const [thread] = h.live();

    mockState.inputAnswers.push(undefined);
    await h.command(REVIEW_COMMANDS.dispute)(thread);
    expect(h.requests.filter((r) => r.type === 'disputeFinding')).toEqual([]);

    mockState.inputAnswers.push('The caller checks it');
    await h.command(REVIEW_COMMANDS.dispute)(thread);
    const opts = window.showInputBox.mock.calls[1][0] as {
      validateInput(v: string): string | null;
    };
    expect(opts.validateInput('  ')).toBe('A dispute needs a reason.');
    expect(h.requests).toContainEqual({
      type: 'disputeFinding',
      findingId: 'f1',
      reason: 'The caller checks it',
    });
    // The reviewer weighs it directly; nothing goes to the agent's composer.
    expect(h.requests.find((r) => r.type === 'askAgent')).toBeUndefined();
    expect(window.showInformationMessage).toHaveBeenCalledWith(
      "Agent Hub: dispute recorded. The reviewer weighs it on the run's next review pass.",
    );
    expect(thread.comments[1]).toMatchObject({
      label: 'Dispute · waiting for the next review pass',
      body: 'The caller checks it',
    });
  });

  it('Dispute on an older Hub that reports no outcome still asks the agent to raise it', async () => {
    const h = harness({ olderHub: true });
    await h.set(state([finding()]));
    const [thread] = h.live();
    mockState.inputAnswers.push('The caller checks it');
    await h.command(REVIEW_COMMANDS.dispute)(thread);
    expect(h.requests).toContainEqual({
      type: 'disputeFinding',
      findingId: 'f1',
      reason: 'The caller checks it',
    });
    expect(h.requests.find((r) => r.type === 'askAgent')).toMatchObject({
      type: 'askAgent',
      prompt: expect.stringContaining('Reason: The caller checks it'),
      selection: { path: 'src/a.ts', startLine: 5, endLine: 5, text: 'line 5' },
    });
    expect(window.showInformationMessage).not.toHaveBeenCalledWith(
      expect.stringContaining('dispute recorded'),
    );
    expect(thread.comments[1]).toMatchObject({ label: 'Dispute', body: 'The caller checks it' });
  });

  it('Ask agent to fix puts the finding and the code where it is now into the composer', async () => {
    const h = harness();
    await h.set(state([finding({ location: { path: 'src/a.ts', line: 5, endLine: 6 } })]));
    const [thread] = h.live();
    await h.command(REVIEW_COMMANDS.askToFix)(thread);
    expect(h.requests.at(-1)).toEqual({
      type: 'askAgent',
      prompt:
        'Fix this Finalize review finding (round 2, severity 7/10) in `src/a.ts` at line 5:\n\n' +
        '> **[7/10]** Missing null check\n',
      selection: {
        path: 'src/a.ts',
        startLine: 5,
        endLine: 6,
        languageId: 'typescript',
        text: 'line 5\nline 6',
      },
    });
  });

  it('re-anchors a closed file that changed on disk before building the prompt and selection', async () => {
    const h = harness({ reviewed: { 'src/a.ts': lines(20).join('\n') } });
    await h.set(state([finding()]));
    const [thread] = h.live();
    expect(startLine(thread)).toBe(4);

    // Three lines inserted above the finding while the file is closed, then Ask agent to fix at once.
    setFile(A, ['new 1', 'new 2', 'new 3', ...lines(20)].join('\n'));
    await h.command(REVIEW_COMMANDS.askToFix)(thread);
    expect(h.requests.at(-1)).toMatchObject({
      type: 'askAgent',
      prompt: expect.stringContaining('in `src/a.ts` at line 8:'),
      selection: { path: 'src/a.ts', startLine: 8, endLine: 8, text: 'line 5' },
    });
    expect(startLine(thread)).toBe(7);
  });

  it('reveals a finding at its line after its closed file changed on disk', async () => {
    const h = harness({ reviewed: { 'src/a.ts': lines(20).join('\n') } });
    await h.set(state([finding()]));
    setFile(A, [...lines(100, 'added'), ...lines(20)].join('\n'));
    await h.command(REVIEW_COMMANDS.reveal)('f1');
    expect(mockState.shown.at(-1)).toMatchObject({ path: A, selection: { start: { line: 104 } } });
    // The checks view follows the new line too.
    const item = h.tree.provider.getTreeItem({ kind: 'finding', id: 'f1' });
    expect(item.description).toBe('src/a.ts:105 · severity 7/10 · open');
  });

  it('works from the checks view for a finding without a location', async () => {
    const h = harness();
    await h.set(state([finding({ id: 'f2', location: undefined })]));
    await h.command(REVIEW_COMMANDS.askToFix)({ kind: 'finding', id: 'f2' });
    expect(h.requests.at(-1)).toEqual({
      type: 'askAgent',
      prompt:
        'Fix this Finalize review finding (round 2, severity 7/10):\n\n> **[7/10]** Missing null check\n',
    });
  });

  it('shows the Hub refusal', async () => {
    const send = vi.fn<BridgeSend>(async (msg) =>
      msg.type === 'replyFinding'
        ? { ok: false, error: 'refused', message: 'This review finding is no longer on the Hub.' }
        : { ok: true },
    );
    const h = harness({ send });
    await h.set(state([finding()]));
    await h.command(REVIEW_COMMANDS.reply)({ thread: h.live()[0], text: 'hi' });
    expect(window.showWarningMessage).toHaveBeenCalledWith(
      'Agent Hub: the reply was not recorded: This review finding is no longer on the Hub.',
    );
  });

  it('turns the actions off with a reason while the Hub is unreachable', async () => {
    const h = harness();
    await h.set(state([finding()], { hubReachable: false }));
    const [thread] = h.live();
    expect(thread.canReply).toBe(false);
    expect(thread.label).toContain('Hub unreachable, actions are off');
    expect(thread.contextValue).toBe('agentHubFinding offline open');

    await h.command(REVIEW_COMMANDS.reply)({ thread, text: 'hi' });
    await h.command(REVIEW_COMMANDS.askToFix)(thread);
    mockState.inputAnswers.push('reason');
    await h.command(REVIEW_COMMANDS.dispute)(thread);
    expect(h.requests.filter((r) => r.type !== 'reviewedFile')).toEqual([]);
    expect(window.showInputBox).not.toHaveBeenCalled();
    expect(window.showWarningMessage).toHaveBeenCalledWith(
      'Agent Hub: cannot reply: the Hub cannot be reached right now. Try again once it is back.',
    );

    await h.set(state([finding()]));
    expect(thread.canReply).toBe(true);
    expect(thread.contextValue).toBe('agentHubFinding online open');
  });
});

describe('on-demand review findings', () => {
  const onDemand = (over: Partial<ShipFinding> = {}) =>
    finding({ id: 'od1', round: null, commit: undefined, onDemand: true, ...over });

  it('labels the thread as an on-demand review and hides Dispute from it', async () => {
    const h = harness();
    await h.set(state([finding(), onDemand({ location: { path: 'src/b.ts', line: 3 } })]));
    const thread = h.live().find((t) => t.uri.fsPath === B)!;
    expect(thread.label).toBe('On-demand review · severity 7/10 · open');
    expect(thread.contextValue).toBe('agentHubOnDemandFinding online open');
    expect(h.live().find((t) => t.uri.fsPath === A)!.contextValue).toBe(
      'agentHubFinding online open',
    );
    const items = h.treeFindings().map((n) => h.tree.provider.getTreeItem(n) as vscode.TreeItem);
    const item = items.find((i) => i.id === 'finding:od1')!;
    expect(item.description).toMatch(/^On-demand review · src\/b\.ts:3/);
    expect(item.contextValue).toBe('agentHubOnDemandFinding online open');
  });

  it('anchors at the current line when the review recorded no commit', async () => {
    const h = harness();
    setFile(A, ['new 1', ...lines(20)].join('\n'));
    await h.set(state([onDemand()]));
    expect(startLine(h.live()[0])).toBe(4);
    expect(h.requests.filter((r) => r.type === 'reviewedFile')).toEqual([]);
  });

  it('refuses Dispute and sends nothing to the Hub', async () => {
    const h = harness();
    await h.set(state([onDemand()]));
    const [thread] = h.live();
    mockState.inputAnswers.push('not wrong');
    await h.command(REVIEW_COMMANDS.dispute)(thread);
    expect(h.requests.filter((r) => r.type === 'disputeFinding')).toEqual([]);
    expect(window.showWarningMessage).toHaveBeenCalledWith(
      expect.stringContaining('on-demand review findings cannot be disputed'),
    );
  });

  it('Ask agent to fix names the on-demand review, not a Finalize round', async () => {
    const h = harness();
    await h.set(state([onDemand()]));
    await h.command(REVIEW_COMMANDS.askToFix)(h.live()[0]);
    expect(h.requests.at(-1)).toMatchObject({
      type: 'askAgent',
      prompt: expect.stringMatching(
        /^Fix this on-demand review finding \(severity 7\/10\) in `src\/a\.ts` at line 5:/,
      ),
      // Sent to the agent, not left in the composer.
      send: true,
    });
  });

  it('leaves a Finalize finding in the composer for the user to send', async () => {
    const h = harness();
    await h.set(state([finding()]));
    await h.command(REVIEW_COMMANDS.askToFix)(h.live()[0]);
    expect(h.requests.at(-1)).not.toHaveProperty('send');
  });

  it('drops the previous review threads when a new review starts', async () => {
    const h = harness();
    await h.set(state([onDemand()]));
    expect(h.live()).toHaveLength(1);
    await h.set(state([]));
    expect(h.live()).toHaveLength(0);
  });
});

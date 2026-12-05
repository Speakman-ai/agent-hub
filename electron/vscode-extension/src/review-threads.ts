/**
 * Reviewer findings from the session's Finalize run, shown where the code is:
 * one comment thread per finding that names a line in a file of this folder,
 * under the Agent Hub review comment controller, and every finding in the
 * Agent Hub checks view, beside the failed checks.
 *
 * Threads are reconciled by finding id on each ship state: updated in place,
 * added, resolved when the Hub reports the finding settled, and disposed when
 * the finding is gone.
 *
 * Line tracking: a finding's line is as of the commit its own review pass
 * read (`finding.commit`; a finding kept from an earlier pass has an older
 * one than the latest pass). A thread is
 * anchored by mapping that line through the diff between the file in the
 * reviewed commit (read through main) and the file now; when main cannot read
 * the commit the line is clamped to the file's length. While the document is
 * open, every edit moves the thread with it; when it is opened again after
 * being closed, the thread is anchored again from the reviewed commit.
 *
 * Actions: Reply and Dispute record a reply on the Hub through main. The
 * run's next review pass weighs it: a dispute is withdrawn or upheld by the
 * reviewer, a reply is shown to it as a comment, and each comment's label
 * says which. A Hub whose recorded reply comes back without an outcome does
 * not weigh disputes itself, so Dispute then puts a message asking the
 * session agent to raise it into the panel composer instead. Ask agent to fix puts the finding and its code in the panel
 * composer; nothing is sent to the agent without the user pressing send.
 *
 * Findings of an on-demand review (`onDemand`) come and go with the latest
 * such review: a new one replaces their threads. They take replies but not
 * disputes, and are labelled apart from Finalize rounds.
 */
import * as path from 'path';
import * as vscode from 'vscode';
import type {
  EditorSelection,
  ShipFinding,
  ShipFindingReply,
  ShipState,
  TurnFileContent,
} from '../../code-mode-editor-protocol.js';
import type { BridgeSend } from './bridge-client.js';
import { CI_COMMANDS, type FailedChecksSource } from './ci-diagnostics.js';
import {
  CHECKS_VIEW_ID,
  createChecksTree,
  findingContextValue,
  type FindingPlace,
} from './checks-tree.js';
import {
  actionsDisabledReason,
  askToFixPrompt,
  clampLine,
  disputePrompt,
  mapSpanThroughDiff,
  replyLabel,
  reviewedSpan,
  shiftSpanByEdits,
  threadLabel,
  type LineSpan,
} from './review-model.js';
import type { ShipStateStore } from './ship-state.js';

export const REVIEW_CONTROLLER_ID = 'agentHub.review';
export const REVIEW_COMMANDS = {
  reply: 'agentHub.review.reply',
  dispute: 'agentHub.review.dispute',
  askToFix: 'agentHub.review.askToFix',
  reveal: 'agentHub.review.reveal',
  showFindings: 'agentHub.showReviewFindings',
} as const;

const REVIEWER = { name: 'Agent Hub reviewer' };
/** Shown on threads while the actions cannot reach the Hub. */
const OFFLINE_NOTE = 'Hub unreachable, actions are off';
/** Lines of code Ask agent to fix copies into the composer. */
const ASK_MAX_LINES = 80;

interface Entry {
  finding: ShipFinding;
  uri: vscode.Uri;
  thread: vscode.CommentThread;
  span: LineSpan;
  /** The document is open, so edits move the thread. */
  tracking: boolean;
  /** Bumped on each anchor, so a slow one does not overwrite a later one. */
  anchorSeq: number;
  /** The latest anchor still running, if any. */
  anchoring: Promise<void> | null;
  /** Replies posted from here that the ship state does not carry yet. */
  localReplies: ShipFindingReply[];
}

export interface ReviewFindings {
  /** Current thread span of a finding, 0-based; for tests. */
  spanOf(id: string): LineSpan | null;
  /** Resolves once the latest ship state has been applied; for tests. */
  settled(): Promise<void>;
}

function rangeOf(span: LineSpan): vscode.Range {
  return new vscode.Range(new vscode.Position(span.start, 0), new vscode.Position(span.end, 0));
}

function lineCount(text: string): number {
  return text.split(/\r?\n/).length;
}

function warn(message: string): void {
  void vscode.window.showWarningMessage(`Agent Hub: ${message}`);
}

export function registerReviewFindings(
  context: vscode.ExtensionContext,
  deps: {
    send: BridgeSend | null;
    folder: string | undefined;
    store: ShipStateStore;
    /** Failed checks, listed beside the findings in the checks view. */
    failures?: FailedChecksSource;
  },
): ReviewFindings {
  const { send, folder, store } = deps;
  const controller = vscode.comments.createCommentController(
    REVIEW_CONTROLLER_ID,
    'Agent Hub review',
  );
  controller.options = {
    prompt: 'Reply to the reviewer',
    placeHolder: 'Your reply is recorded on the Hub with this finding.',
  };
  const entries = new Map<string, Entry>();
  let state: ShipState | null = null;
  const reviewedCache = new Map<string, Promise<string | null>>();

  const online = () => !!send && !!state?.hubReachable;
  const disabledReason = () => actionsDisabledReason(!!send, !!state?.hubReachable);

  function repliesOf(entry: { finding: ShipFinding; localReplies: ShipFindingReply[] }) {
    const known = new Set(entry.finding.replies.map((r) => r.id));
    entry.localReplies = entry.localReplies.filter((r) => !known.has(r.id));
    return [...entry.finding.replies, ...entry.localReplies];
  }

  function render(entry: Entry, statusChanged: boolean): void {
    const f = entry.finding;
    const { thread } = entry;
    thread.label = online() ? threadLabel(f) : `${threadLabel(f)} · ${OFFLINE_NOTE}`;
    const body = new vscode.MarkdownString(f.body);
    thread.comments = [
      {
        body,
        mode: vscode.CommentMode.Preview,
        author: REVIEWER,
        ...(f.status === 'disputed' ? { label: 'Disputed' } : {}),
      },
      ...repliesOf(entry).map((r) => ({
        body: r.body,
        mode: vscode.CommentMode.Preview,
        author: { name: r.author || 'You' },
        ...(replyLabel(r) ? { label: replyLabel(r) } : {}),
        timestamp: new Date(r.createdAt),
      })),
    ];
    thread.state =
      f.status === 'settled'
        ? vscode.CommentThreadState.Resolved
        : vscode.CommentThreadState.Unresolved;
    // Only on a status change, so a thread the user collapsed stays collapsed.
    if (statusChanged) {
      thread.collapsibleState =
        f.status === 'settled'
          ? vscode.CommentThreadCollapsibleState.Collapsed
          : vscode.CommentThreadCollapsibleState.Expanded;
    }
    thread.canReply = online();
    thread.contextValue = findingContextValue(f, online());
  }

  function openDocument(uri: vscode.Uri): vscode.TextDocument | undefined {
    const key = uri.toString();
    return vscode.workspace.textDocuments.find((d) => d.uri.toString() === key);
  }

  /** The file as the finding's own review pass read it; null when that commit is unknown here. */
  async function reviewedText(finding: ShipFinding, relPath: string): Promise<string | null> {
    const commit = finding.commit;
    if (!commit || !send) return null;
    const key = `${commit}\u0000${relPath}`;
    let hit = reviewedCache.get(key);
    if (!hit) {
      hit = send({ type: 'reviewedFile', commit, path: relPath }).then((reply) => {
        const file: TurnFileContent | undefined = reply.ok ? reply.file : undefined;
        return file?.kind === 'text' ? file.text : null;
      });
      reviewedCache.set(key, hit);
      // A failed read is retried next time.
      void hit.then((text) => {
        if (text === null) reviewedCache.delete(key);
      });
    }
    return hit;
  }

  async function currentText(entry: Entry): Promise<string | null> {
    const doc = openDocument(entry.uri);
    if (doc) return doc.getText();
    try {
      return new TextDecoder().decode(await vscode.workspace.fs.readFile(entry.uri));
    } catch {
      return null;
    }
  }

  /** Puts the thread where the reviewed line is in the file now. */
  function anchor(entry: Entry): Promise<void> {
    const p: Promise<void> = placeFromReview(entry).finally(() => {
      if (entry.anchoring === p) entry.anchoring = null;
    });
    entry.anchoring = p;
    return p;
  }

  /**
   * The thread's span as the file is now. A file that is not open may have
   * changed on disk since the last anchor, so it is anchored again first.
   */
  async function currentSpan(entry: Entry): Promise<LineSpan> {
    if (!entry.tracking) track(anchor(entry));
    while (entry.anchoring) await entry.anchoring.catch(() => {});
    return entry.span;
  }

  async function placeFromReview(entry: Entry): Promise<void> {
    const seq = ++entry.anchorSeq;
    const relPath = entry.finding.location?.path;
    if (!relPath) return;
    const reviewed = await reviewedText(entry.finding, relPath);
    const now = await currentText(entry);
    if (seq !== entry.anchorSeq || entries.get(entry.finding.id) !== entry || now === null) return;
    let span: LineSpan | null;
    if (reviewed !== null) {
      const from = reviewedSpan(entry.finding, lineCount(reviewed));
      span = from ? mapSpanThroughDiff(reviewed, now, from) : null;
    } else {
      span = reviewedSpan(entry.finding, lineCount(now));
    }
    if (!span) return;
    entry.span = span;
    entry.tracking = !!openDocument(entry.uri);
    entry.thread.range = rangeOf(span);
    // The checks view shows the line too.
    tree.refresh();
  }

  async function fileExists(uri: vscode.Uri): Promise<boolean> {
    try {
      await vscode.workspace.fs.stat(uri);
      return true;
    } catch {
      return false;
    }
  }

  async function reconcile(next: ShipState): Promise<void> {
    const previousOnline = online();
    state = next;
    const onlineChanged = previousOnline !== online();
    const seen = new Set<string>();
    for (const finding of next.findings) {
      seen.add(finding.id);
      const loc = finding.location;
      const uri = folder && loc?.line ? vscode.Uri.file(path.join(folder, loc.path)) : null;
      const existing = entries.get(finding.id);
      // No location, no line, or the file is gone: the checks view lists it.
      if (!uri || !(await fileExists(uri))) {
        if (existing) {
          existing.thread.dispose();
          entries.delete(finding.id);
        }
        continue;
      }
      if (existing) {
        const statusChanged = existing.finding.status !== finding.status;
        const changed =
          statusChanged ||
          onlineChanged ||
          JSON.stringify(existing.finding) !== JSON.stringify(finding);
        existing.finding = finding;
        if (changed) render(existing, statusChanged);
        continue;
      }
      const span = reviewedSpan(finding, Number.MAX_SAFE_INTEGER) ?? { start: 0, end: 0 };
      const entry: Entry = {
        finding,
        uri,
        thread: controller.createCommentThread(uri, rangeOf(span), []),
        span,
        tracking: false,
        anchorSeq: 0,
        anchoring: null,
        localReplies: [],
      };
      entries.set(finding.id, entry);
      render(entry, true);
      track(anchor(entry));
    }
    for (const [id, entry] of entries) {
      if (seen.has(id)) continue;
      entry.thread.dispose();
      entries.delete(id);
    }
    tree.refresh();
  }

  function place(id: string): FindingPlace {
    const entry = entries.get(id);
    if (!entry || !entry.finding.location) return null;
    return { path: entry.finding.location.path, line: entry.span.start + 1 };
  }

  const tree = createChecksTree({
    findings: () => state?.findings ?? [],
    place,
    online,
    revealCommand: REVIEW_COMMANDS.reveal,
    diffOnly: () => state?.run?.reviewerDiffOnly,
    failures: deps.failures,
    openFailureCommand: CI_COMMANDS.openFailure,
  });
  const failuresChanged = deps.failures?.onDidChange(() => tree.refresh());

  function findingFrom(arg: unknown): { finding: ShipFinding; entry: Entry | null } | null {
    let id: string | null = null;
    if (typeof arg === 'string') id = arg;
    else if (arg && typeof arg === 'object') {
      const a = arg as { kind?: unknown; id?: unknown; thread?: unknown };
      if (a.kind === 'finding' && typeof a.id === 'string') id = a.id;
      else {
        const thread = (a.thread ?? arg) as vscode.CommentThread;
        for (const entry of entries.values())
          if (entry.thread === thread) return { finding: entry.finding, entry };
      }
    }
    if (!id) return null;
    const finding = state?.findings.find((f) => f.id === id);
    return finding ? { finding, entry: entries.get(id) ?? null } : null;
  }

  function addLocalReply(id: string, reply: ShipFindingReply | undefined): void {
    const entry = entries.get(id);
    if (!entry || !reply) return;
    entry.localReplies.push(reply);
    render(entry, false);
  }

  async function reply(arg: vscode.CommentReply): Promise<void> {
    const target = findingFrom(arg);
    const text = arg?.text?.trim() ?? '';
    if (!target || !text) return;
    const reason = disabledReason();
    if (reason || !send) {
      warn(`cannot reply: ${reason}`);
      return;
    }
    const res = await send({ type: 'replyFinding', findingId: target.finding.id, body: text });
    if (!res.ok) {
      warn(`the reply was not recorded: ${res.message}`);
      return;
    }
    addLocalReply(target.finding.id, res.reply);
  }

  /** The code at `span`, which the caller got from {@link currentSpan}. */
  async function selectionFor(entry: Entry, span: LineSpan): Promise<EditorSelection | undefined> {
    const loc = entry.finding.location;
    if (!loc) return undefined;
    try {
      const doc = await vscode.workspace.openTextDocument(entry.uri);
      const last = clampLine(Math.min(span.end, span.start + ASK_MAX_LINES - 1), doc.lineCount);
      const start = clampLine(span.start, doc.lineCount);
      const range = new vscode.Range(new vscode.Position(start, 0), doc.lineAt(last).range.end);
      return {
        path: loc.path,
        startLine: start + 1,
        endLine: last + 1,
        languageId: doc.languageId,
        text: doc.getText(range),
      };
    } catch {
      return undefined;
    }
  }

  /**
   * Fills the composer with `build(line)` and the finding's code, or with
   * `sendNow` sends both to the session agent. Every action that names where
   * a finding is goes through here, so the line and the code both come from
   * the span as the file is now.
   */
  async function askAgent(
    entry: Entry | null,
    build: (line: number | null) => string,
    sendNow = false,
  ): Promise<boolean> {
    if (!send) return false;
    const span = entry ? await currentSpan(entry) : null;
    const prompt = build(span ? span.start + 1 : null);
    const selection = entry && span ? await selectionFor(entry, span) : undefined;
    const res = await send({
      type: 'askAgent',
      prompt,
      ...(selection ? { selection } : {}),
      ...(sendNow ? { send: true as const } : {}),
    });
    if (!res.ok) warn(res.message);
    return res.ok;
  }

  async function askToFix(arg: unknown): Promise<void> {
    const target = findingFrom(arg);
    if (!target) return;
    const reason = disabledReason();
    if (reason) {
      warn(`cannot ask the agent: ${reason}`);
      return;
    }
    // An on-demand finding goes straight to the agent: the review was asked
    // for mid-task to get fixes, and no later review pass weighs it.
    const sent = await askAgent(
      target.entry,
      (line) => askToFixPrompt(target.finding, line),
      !!target.finding.onDemand,
    );
    if (sent && target.finding.onDemand) {
      void vscode.window.showInformationMessage('Agent Hub: sent the finding to the agent.');
    }
  }

  async function dispute(arg: unknown): Promise<void> {
    const target = findingFrom(arg);
    if (!target) return;
    if (target.finding.onDemand) {
      warn(
        'on-demand review findings cannot be disputed: no later review pass weighs them. Reply instead, or ask the agent to fix it.',
      );
      return;
    }
    const disabled = disabledReason();
    if (disabled || !send) {
      warn(`cannot dispute: ${disabled}`);
      return;
    }
    const reason = await vscode.window.showInputBox({
      title: 'Dispute review finding',
      prompt:
        "Why is this finding wrong? The reviewer weighs the reason on the run's next review pass and withdraws or upholds the finding.",
      ignoreFocusOut: true,
      validateInput: (value: string) => (value.trim() ? null : 'A dispute needs a reason.'),
    });
    if (reason === undefined || !reason.trim()) return;
    const res = await send({ type: 'disputeFinding', findingId: target.finding.id, reason });
    if (!res.ok) {
      warn(`the dispute was not recorded: ${res.message}`);
      return;
    }
    addLocalReply(target.finding.id, res.reply);
    if (!res.reply?.outcome) {
      await askAgent(target.entry, (line) => disputePrompt(target.finding, line, reason));
      return;
    }
    void vscode.window.showInformationMessage(
      "Agent Hub: dispute recorded. The reviewer weighs it on the run's next review pass.",
    );
  }

  async function reveal(id: unknown): Promise<void> {
    const entry = typeof id === 'string' ? entries.get(id) : undefined;
    if (!entry) return;
    entry.thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
    const range = rangeOf(await currentSpan(entry));
    await vscode.window.showTextDocument(entry.uri, { selection: range, preview: false });
  }

  const anchoring = new Set<Promise<void>>();
  function track(p: Promise<void>): void {
    const done = p.catch(() => {}).finally(() => anchoring.delete(done));
    anchoring.add(done);
  }

  // Ship states are applied one at a time, in order.
  let chain: Promise<void> = Promise.resolve();
  const apply = (next: ShipState) => {
    chain = chain.then(() => reconcile(next)).catch(() => {});
  };
  const current = store.current();
  if (current) apply(current);

  context.subscriptions.push(
    controller,
    tree,
    { dispose: () => failuresChanged?.dispose() },
    store.onDidChange((next) => apply(next)),
    vscode.workspace.onDidChangeTextDocument((event) => {
      if (!event?.document || !event.contentChanges?.length) return;
      const key = event.document.uri.toString();
      const edits = event.contentChanges.map((c) => ({
        startLine: c.range.start.line,
        startCharacter: c.range.start.character,
        endLine: c.range.end.line,
        endCharacter: c.range.end.character,
        text: c.text,
      }));
      let moved = false;
      for (const entry of entries.values()) {
        if (entry.uri.toString() !== key) continue;
        entry.tracking = true;
        entry.span = shiftSpanByEdits(entry.span, edits);
        entry.thread.range = rangeOf(entry.span);
        moved = true;
      }
      if (moved) tree.refresh();
    }),
    vscode.workspace.onDidOpenTextDocument((doc) => {
      if (!doc?.uri) return;
      const key = doc.uri.toString();
      for (const entry of entries.values()) {
        if (entry.uri.toString() === key && !entry.tracking) track(anchor(entry));
      }
    }),
    vscode.workspace.onDidCloseTextDocument((doc) => {
      if (!doc?.uri) return;
      const key = doc.uri.toString();
      for (const entry of entries.values())
        if (entry.uri.toString() === key) entry.tracking = false;
    }),
    vscode.commands.registerCommand(REVIEW_COMMANDS.reply, (arg: vscode.CommentReply) =>
      reply(arg),
    ),
    vscode.commands.registerCommand(REVIEW_COMMANDS.dispute, (arg: unknown) => dispute(arg)),
    vscode.commands.registerCommand(REVIEW_COMMANDS.askToFix, (arg: unknown) => askToFix(arg)),
    vscode.commands.registerCommand(REVIEW_COMMANDS.reveal, (id: unknown) => reveal(id)),
    vscode.commands.registerCommand(REVIEW_COMMANDS.showFindings, () =>
      vscode.commands.executeCommand(`${CHECKS_VIEW_ID}.focus`),
    ),
    { dispose: () => entries.forEach((e) => e.thread.dispose()) },
  );

  return {
    spanOf: (id) => entries.get(id)?.span ?? null,
    settled: async () => {
      await chain;
      while (anchoring.size) await Promise.all([...anchoring]);
    },
  };
}

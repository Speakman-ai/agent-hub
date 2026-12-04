/**
 * Failed checks from the session's latest Finalize run in the Problems
 * panel: one Error diagnostic per failure with a file, labelled with its
 * job, under the Agent Hub checks collection. The checks view lists every
 * failed job with its failures, including those with no file.
 *
 * Lifecycle: a new run id clears the previous run's diagnostics at once;
 * the run's results fill in as its jobs finish, and a passed run leaves the
 * collection empty. Each ship state updates only the files whose
 * diagnostics changed. The results belong to the commit the run checked, so
 * every edit since the run started is logged per file: it moves the
 * diagnostics shown, and a failure that arrives later is placed by replaying
 * the file's log, so all of a file's diagnostics agree on where its lines
 * are. Edited files mark the results as older than the edits instead of
 * dropping them. The collection is disposed with the window.
 *
 * Send failure to chat (a quick fix, a tree action and a command) and the
 * job-level variant put the failure text into the panel composer through
 * the askAgent bridge request; nothing is sent. Open job log shows the job's
 * Finalize step log in the panel.
 */
import * as path from 'path';
import * as vscode from 'vscode';
import type { ShipFailure, ShipState } from '../../code-mode-editor-protocol.js';
import type { BridgeSend } from './bridge-client.js';
import {
  diagnosticsByFile,
  failedJobs,
  failurePrompt,
  fileSignature,
  jobPrompt,
  placeAfterEdits,
  placeThroughLog,
  shownFailures,
  type DiagnosticSpec,
  type FailedJob,
  type TextEdit,
} from './ci-failures.js';
import type { ShipStateStore } from './ship-state.js';

export const CI_DIAGNOSTICS_NAME = 'Agent Hub checks';
export const CI_COMMANDS = {
  sendFailure: 'agentHub.checks.sendFailure',
  sendJobFailures: 'agentHub.checks.sendJobFailures',
  openJobLog: 'agentHub.checks.openJobLog',
  openFailure: 'agentHub.checks.openFailure',
} as const;

/** Change events kept per file for placing failures that arrive later; past it, the log is dropped. */
const EDIT_LOG_MAX = 5000;

const NOT_CONNECTED = 'Agent Hub: this editor is not connected to an Agent Hub session.';

/** What the checks view reads about failed checks. */
export interface FailedChecksSource {
  jobs(): readonly FailedJob[];
  failure(index: number): ShipFailure | undefined;
  /** Where a located failure's diagnostic is now, 1-based; null when it has none. */
  place(index: number): { path: string; line: number } | null;
  /** Files were edited since the run checked them. */
  stale(): boolean;
  onDidChange(listener: () => void): vscode.Disposable;
}

export interface FailedChecks extends FailedChecksSource {
  /** Worktree-relative paths that have diagnostics; for tests. */
  files(): string[];
}

interface FileEntry {
  uri: vscode.Uri;
  signature: string;
  diagnostics: vscode.Diagnostic[];
}

function toDiagnostic(spec: DiagnosticSpec): vscode.Diagnostic {
  const range = new vscode.Range(
    new vscode.Position(spec.startLine, spec.startCharacter),
    new vscode.Position(spec.endLine, spec.endCharacter),
  );
  const d = new vscode.Diagnostic(range, spec.message, vscode.DiagnosticSeverity.Error);
  d.source = spec.source;
  if (spec.code) d.code = spec.code;
  return d;
}

/** Index of a tree node, a quick fix argument or a bare number. */
function indexFrom(arg: unknown): number | null {
  if (typeof arg === 'number' && Number.isInteger(arg)) return arg;
  if (arg && typeof arg === 'object' && 'index' in arg) {
    const i = (arg as { index: unknown }).index;
    if (typeof i === 'number' && Number.isInteger(i)) return i;
  }
  return null;
}

function keyFrom(arg: unknown): string | null {
  if (arg && typeof arg === 'object' && 'key' in arg) {
    const k = (arg as { key: unknown }).key;
    if (typeof k === 'string') return k;
  }
  return null;
}

export function registerCiFailures(
  context: vscode.ExtensionContext,
  deps: { send: BridgeSend | null; folder: string | undefined; store: ShipStateStore },
): FailedChecks {
  const { send, folder, store } = deps;
  const collection = vscode.languages.createDiagnosticCollection(CI_DIAGNOSTICS_NAME);
  const files = new Map<string, FileEntry>();
  /** Diagnostic to failure index, for the quick fix; rebuilt per file. */
  const failureOf = new Map<vscode.Diagnostic, number>();
  /** Failure index to its diagnostic, for the tree. */
  const diagnosticOf = new Map<number, vscode.Diagnostic>();
  /**
   * Every change event per file (URI string) since the current run started,
   * in order. A run reports lines of the commit it checked, so a failure that
   * arrives after the user edited its file is placed by replaying these, the
   * same way the edits moved the diagnostics already shown.
   */
  const editLog = new Map<string, TextEdit[][]>();
  /** Files whose log outgrew its cap: their later failures are placed as reported. */
  const logDropped = new Set<string>();
  let state: ShipState | null = null;
  let runId: string | null = null;
  let jobs: FailedJob[] = [];
  let stale = false;
  const changed = new vscode.EventEmitter<void>();

  const uriFor = (rel: string) => vscode.Uri.file(path.join(folder ?? '', ...rel.split('/')));

  function index(entry: FileEntry, specs: readonly DiagnosticSpec[]): void {
    entry.diagnostics.forEach((d, i) => {
      failureOf.set(d, specs[i].index);
      diagnosticOf.set(specs[i].index, d);
    });
  }

  function forget(entry: FileEntry): void {
    for (const d of entry.diagnostics) failureOf.delete(d);
  }

  /** Files that have diagnostics and were edited since the run started. */
  function computeStale(): boolean {
    for (const entry of files.values()) {
      const key = entry.uri.toString();
      if (editLog.get(key)?.length || logDropped.has(key)) return true;
    }
    return false;
  }

  function apply(next: ShipState): void {
    state = next;
    const nextRun = next.run?.id ?? null;
    if (nextRun !== runId) {
      collection.clear();
      files.clear();
      failureOf.clear();
      editLog.clear();
      logDropped.clear();
      runId = nextRun;
    }
    diagnosticOf.clear();
    const byFile = folder
      ? diagnosticsByFile(shownFailures(next))
      : new Map<string, DiagnosticSpec[]>();
    for (const [rel, entry] of [...files]) {
      if (byFile.has(rel)) continue;
      forget(entry);
      collection.delete(entry.uri);
      files.delete(rel);
    }
    for (const [rel, specs] of byFile) {
      const signature = fileSignature(specs);
      const existing = files.get(rel);
      if (existing && existing.signature === signature) {
        // Unchanged: the diagnostics already follow every edit; only the indexes may differ.
        index(existing, specs);
        continue;
      }
      if (existing) forget(existing);
      const uri = existing?.uri ?? uriFor(rel);
      const log = editLog.get(uri.toString()) ?? [];
      const entry: FileEntry = {
        uri,
        signature,
        diagnostics: specs.map((spec) => toDiagnostic(placeThroughLog(spec, log))),
      };
      index(entry, specs);
      files.set(rel, entry);
      collection.set(entry.uri, entry.diagnostics);
    }
    jobs = failedJobs(next);
    stale = computeStale();
    changed.fire();
  }

  function record(key: string, batch: TextEdit[]): void {
    if (logDropped.has(key)) return;
    const log = editLog.get(key) ?? [];
    if (log.length >= EDIT_LOG_MAX) {
      editLog.delete(key);
      logDropped.add(key);
      return;
    }
    log.push(batch);
    editLog.set(key, log);
  }

  function onEdit(event: vscode.TextDocumentChangeEvent): void {
    if (!event?.document || !event.contentChanges?.length || !runId) return;
    const uri = event.document.uri;
    if (uri.scheme !== 'file') return;
    const key = uri.toString();
    const batch: TextEdit[] = event.contentChanges.map((c) => ({
      startLine: c.range.start.line,
      startCharacter: c.range.start.character,
      endLine: c.range.end.line,
      endCharacter: c.range.end.character,
      text: c.text,
    }));
    record(key, batch);
    const entry = [...files.values()].find((e) => e.uri.toString() === key);
    if (!entry) return;
    const shifted = entry.diagnostics.map((d) => {
      const placed = placeAfterEdits(
        {
          startLine: d.range.start.line,
          startCharacter: d.range.start.character,
          endLine: d.range.end.line,
          endCharacter: d.range.end.character,
        },
        batch,
      );
      const n = new vscode.Diagnostic(
        new vscode.Range(
          new vscode.Position(placed.startLine, placed.startCharacter),
          new vscode.Position(placed.endLine, placed.endCharacter),
        ),
        d.message,
        d.severity,
      );
      n.source = d.source;
      if (d.code !== undefined) n.code = d.code;
      const i = failureOf.get(d);
      failureOf.delete(d);
      if (i !== undefined) {
        failureOf.set(n, i);
        diagnosticOf.set(i, n);
      }
      return n;
    });
    entry.diagnostics = shifted;
    collection.set(entry.uri, shifted);
    if (!stale) {
      stale = true;
      changed.fire();
    }
  }

  async function askAgent(prompt: string): Promise<void> {
    if (!send) {
      void vscode.window.showWarningMessage(NOT_CONNECTED);
      return;
    }
    const reply = await send({ type: 'askAgent', prompt });
    if (!reply.ok) void vscode.window.showWarningMessage(`Agent Hub: ${reply.message}`);
  }

  /** The failure under the cursor, else one the user picks. */
  async function pickFailure(): Promise<number | null> {
    const editor = vscode.window.activeTextEditor;
    if (editor) {
      const entry = [...files.values()].find(
        (e) => e.uri.toString() === editor.document.uri.toString(),
      );
      const line = editor.selection.active.line;
      const hit = entry?.diagnostics.find(
        (d) => d.range.start.line <= line && line <= d.range.end.line,
      );
      const i = hit ? failureOf.get(hit) : undefined;
      if (i !== undefined) return i;
    }
    const failures = shownFailures(state);
    if (!failures.length) {
      void vscode.window.showInformationMessage(
        'Agent Hub: the latest Finalize run has no failed checks.',
      );
      return null;
    }
    const picked = await vscode.window.showQuickPick(
      failures.map((f, i) => ({
        label: f.test || f.message.split('\n')[0].slice(0, 120),
        description: f.job ?? undefined,
        detail: f.location?.path,
        index: i,
      })),
      { placeHolder: 'Failure to send to chat' },
    );
    return picked ? picked.index : null;
  }

  async function sendFailure(arg: unknown): Promise<void> {
    const i = indexFrom(arg) ?? (await pickFailure());
    if (i === null) return;
    const failure = state?.failures[i];
    if (!failure) return;
    await askAgent(failurePrompt(failure));
  }

  async function sendJobFailures(arg: unknown): Promise<void> {
    const key = keyFrom(arg);
    const job = jobs.find((j) => j.key === key);
    if (!job || !state) return;
    await askAgent(jobPrompt(job, state.failures));
  }

  async function openJobLog(arg: unknown): Promise<void> {
    const key = keyFrom(arg);
    const job = jobs.find((j) => j.key === key);
    const run = state?.run;
    if (!job || !run) return;
    if (!send) {
      void vscode.window.showWarningMessage(NOT_CONNECTED);
      return;
    }
    if (job.logStepIndex === null || job.logStepIndex < 1) {
      void vscode.window.showInformationMessage(
        `Agent Hub: the Hub has no log for ${job.label}. Open the Finalize run in chat.`,
      );
      return;
    }
    const reply = await send({
      type: 'focusPanel',
      tab: 'chat',
      target: { log: { runId: run.id, stepIndex: job.logStepIndex, name: job.label } },
    });
    if (!reply.ok) void vscode.window.showWarningMessage(`Agent Hub: ${reply.message}`);
  }

  function place(i: number): { path: string; line: number } | null {
    const failure = state?.failures[i];
    const d = diagnosticOf.get(i);
    if (!failure?.location || !d) return null;
    return { path: failure.location.path, line: d.range.start.line + 1 };
  }

  async function openFailure(arg: unknown): Promise<void> {
    const i = indexFrom(arg);
    const d = i === null ? undefined : diagnosticOf.get(i);
    const entry = d && [...files.values()].find((e) => e.diagnostics.includes(d));
    if (!d || !entry) return;
    const at = new vscode.Range(d.range.start, d.range.start);
    await vscode.window.showTextDocument(entry.uri, { selection: at, preview: false });
  }

  const quickFix: vscode.CodeActionProvider = {
    provideCodeActions(_doc, _range, ctx) {
      const actions: vscode.CodeAction[] = [];
      for (const d of ctx.diagnostics) {
        const i = failureOf.get(d);
        if (i === undefined) continue;
        const action = new vscode.CodeAction(
          'Send failure to chat',
          vscode.CodeActionKind.QuickFix,
        );
        action.diagnostics = [d];
        action.command = {
          command: CI_COMMANDS.sendFailure,
          title: 'Send failure to chat',
          arguments: [{ index: i }],
        };
        actions.push(action);
      }
      return actions;
    },
  };

  const current = store.current();
  if (current) apply(current);

  context.subscriptions.push(
    collection,
    changed,
    store.onDidChange((next) => apply(next)),
    vscode.workspace.onDidChangeTextDocument((event) => onEdit(event)),
    vscode.languages.registerCodeActionsProvider({ scheme: 'file' }, quickFix, {
      providedCodeActionKinds: [vscode.CodeActionKind.QuickFix],
    }),
    vscode.commands.registerCommand(CI_COMMANDS.sendFailure, (arg: unknown) => sendFailure(arg)),
    vscode.commands.registerCommand(CI_COMMANDS.sendJobFailures, (arg: unknown) =>
      sendJobFailures(arg),
    ),
    vscode.commands.registerCommand(CI_COMMANDS.openJobLog, (arg: unknown) => openJobLog(arg)),
    vscode.commands.registerCommand(CI_COMMANDS.openFailure, (arg: unknown) => openFailure(arg)),
  );

  return {
    jobs: () => jobs,
    failure: (i) => state?.failures[i],
    place,
    stale: () => stale,
    onDidChange: (listener) => changed.event(listener),
    files: () => [...files.keys()],
  };
}

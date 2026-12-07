/**
 * Diffs the Code view's Changes sidebar asks for: a worktree file at one
 * commit against another commit or against the disk. Each side at a commit
 * is a read-only document of the `agenthub-ref` scheme, read with git in the
 * worktree. A side is empty only when git confirms the path is not in that
 * commit (an added or deleted file); any other git failure is reported
 * instead of showing a false addition or deletion.
 */
import { execFile } from 'child_process';
import path from 'path';
import * as vscode from 'vscode';
import type { EditorBridgeEvent } from '../../code-mode-editor-protocol.js';

export const REF_SCHEME = 'agenthub-ref';
const MAX_REF_BYTES = 16 * 1024 * 1024;

type OpenDiffEvent = Extract<EditorBridgeEvent, { type: 'openDiff' }>;

/** A file at `ref`, or the empty document when `ref` is null. */
export function refUri(root: string, relative: string, ref: string | null): vscode.Uri {
  return vscode.Uri.from({
    scheme: REF_SCHEME,
    path: `/${relative}`,
    query: JSON.stringify({ root, ref }),
  });
}

export type GitResult = { ok: true; stdout: string } | { ok: false; error: string };
export type GitRun = (root: string, args: string[]) => Promise<GitResult>;

const gitRun: GitRun = (root, args) =>
  new Promise((resolve) => {
    execFile(
      'git',
      args,
      { cwd: root, timeout: 10_000, maxBuffer: MAX_REF_BYTES, encoding: 'utf8' },
      (err, stdout, stderr) => {
        if (!err) return resolve({ ok: true, stdout: String(stdout) });
        const detail = String(stderr ?? '').trim() || err.message;
        resolve({ ok: false, error: detail });
      },
    );
  });

/**
 * The text of a `refUri`. Empty for the null ref and for a path git lists as
 * absent at that commit; throws when git cannot answer or read the file.
 */
export async function readRefUri(uri: vscode.Uri, run: GitRun = gitRun): Promise<string> {
  let parsed: { root?: unknown; ref?: unknown };
  try {
    parsed = JSON.parse(uri.query) as typeof parsed;
  } catch {
    throw new Error('The diff side is malformed.');
  }
  const relative = uri.path.replace(/^\/+/, '');
  if (typeof parsed.root !== 'string' || !relative) throw new Error('The diff side is malformed.');
  if (parsed.ref === null) return '';
  if (typeof parsed.ref !== 'string' || !/^[0-9a-f]{40}$/.test(parsed.ref)) {
    throw new Error('The diff side is not a commit.');
  }
  // ls-tree paths are relative to the worktree folder (which can sit below the
  // repository root) and list nothing, with success, for a path not in the tree.
  const listed = await run(parsed.root, ['ls-tree', parsed.ref, '--', `./${relative}`]);
  if (!listed.ok) throw new Error(listed.error);
  if (!listed.stdout.trim()) return '';
  const shown = await run(parsed.root, ['show', `${parsed.ref}:./${relative}`]);
  if (!shown.ok) throw new Error(shown.error);
  return shown.stdout;
}

/** Sides read by openRefDiff, handed to the provider once so it does not run git again. */
const prefetched = new Map<string, string>();

async function prefetch(uri: vscode.Uri, run: GitRun): Promise<void> {
  if (uri.scheme === REF_SCHEME) prefetched.set(uri.toString(), await readRefUri(uri, run));
}

export async function openRefDiff(event: OpenDiffEvent, run: GitRun = gitRun): Promise<void> {
  try {
    const left = refUri(event.root, event.oldPath ?? event.path, event.base);
    const right = event.head
      ? refUri(event.root, event.path, event.head)
      : event.disk
        ? vscode.Uri.file(event.disk)
        : refUri(event.root, event.path, null);
    await prefetch(left, run);
    await prefetch(right, run);
    const name = path.posix.basename(event.path);
    const to = event.head ? event.head.slice(0, 7) : 'working tree';
    await vscode.commands.executeCommand(
      'vscode.diff',
      left,
      right,
      `${name} (${event.base.slice(0, 7)} ↔ ${to})`,
      { preview: true },
    );
  } catch (err) {
    void vscode.window.showWarningMessage(
      `Agent Hub: could not open the diff: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export function registerRefDiff(context: vscode.ExtensionContext, run: GitRun = gitRun): void {
  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(REF_SCHEME, {
      provideTextDocumentContent: (uri) => {
        const key = uri.toString();
        const text = prefetched.get(key);
        if (text === undefined) return readRefUri(uri, run);
        prefetched.delete(key);
        return text;
      },
    }),
  );
}

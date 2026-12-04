/**
 * Main's side of Code mode's Agent changes view.
 *
 * The bundled server asks main to snapshot a session's folder when a turn
 * starts and when it ends (DESKTOP_RUNNER_IPC_TURN_SNAPSHOT); main writes
 * the snapshots with git (code-mode-turn-snapshot.ts), answers, and then
 * pushes the finished turn's file list to the session's editor extension.
 * The extension reads turn-start content and discards a file's changes
 * through the editor bridge, which calls back in here.
 *
 * Git work on one folder runs one operation at a time, so a discard never
 * races a snapshot.
 *
 * A folder that is not a git repository (an Open Folder project can be any
 * folder) is skipped quietly: no snapshot, no error. The view asks for its
 * turns and gets `not-git`, and offers to initialize a repository.
 *
 * When the server stops waiting for a snapshot (DESKTOP_RUNNER_IPC_TURN_SNAPSHOT_CANCEL)
 * the turn has moved on, so the snapshot could hold the agent's edits: it is
 * aborted, and any ref it already wrote is deleted.
 */
import path from 'path';
import {
  DESKTOP_RUNNER_IPC_TURN_SNAPSHOT,
  DESKTOP_RUNNER_IPC_TURN_SNAPSHOT_CANCEL,
  DESKTOP_RUNNER_IPC_TURN_SNAPSHOT_RESULT,
} from '../shared/utils/desktopRunnerProtocol.js';
import type { EditorPushResult } from './code-mode-editor-bridge.js';
import type {
  EditorBridgeEventBody,
  TurnChangesSummary,
  TurnFileContent,
  TurnFileMoment,
} from './code-mode-editor-protocol.js';
import * as snapshots from './code-mode-turn-snapshot.js';
import { isTurnId } from './code-mode-turn-snapshot.js';
import { resolveWorktreeTarget, type WorktreePathResult } from './code-mode-worktree-path.js';

export type TurnSnapshots = Pick<
  typeof snapshots,
  | 'recordTurnStart'
  | 'recordTurnEnd'
  | 'deleteTurnSnapshot'
  | 'readTurn'
  | 'listTurns'
  | 'readTurnFile'
  | 'restoreTurnFile'
  | 'isGitRepository'
  | 'initRepository'
>;

export type TurnRequestResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      error: 'no-window' | 'no-turn' | 'bad-request' | 'not-git' | 'unavailable';
      message: string;
    };

export const NOT_GIT_MESSAGE = 'This folder is not a git repository.';

export interface TurnChangesDeps {
  /** The worktree of the session's open Code mode window; null when it has none. */
  folderOf(sessionId: string): string | null;
  push(sessionId: string, event: EditorBridgeEventBody): Promise<EditorPushResult>;
  snapshots?: TurnSnapshots;
  resolveTarget?: (worktree: string, relative: string) => Promise<WorktreePathResult>;
  log?: (message: string) => void;
}

/** Finished requests remembered for a cancel that crosses the reply. */
const SETTLED_REQUESTS_KEPT = 64;

interface SnapshotRequest {
  phase: 'start' | 'end';
  sessionId: string;
  turnId: string;
  folder: string;
  controller: AbortController;
  settled: boolean;
  cancelled: boolean;
  /** Its turn was pushed to the editor; a cancel must take it back. */
  announced: boolean;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function createTurnChanges(deps: TurnChangesDeps) {
  const git = deps.snapshots ?? snapshots;
  const resolveTarget = deps.resolveTarget ?? resolveWorktreeTarget;
  const log = deps.log ?? (() => {});
  const queues = new Map<string, Promise<unknown>>();

  /** Run `fn` after every earlier operation on `folder`. */
  function serial<T>(folder: string, fn: () => Promise<T>): Promise<T> {
    const prev = queues.get(folder) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const settled = next.catch(() => {});
    queues.set(folder, settled);
    void settled.then(() => {
      if (queues.get(folder) === settled) queues.delete(folder);
    });
    return next;
  }

  const requests = new Map<string, SnapshotRequest>();

  async function turnStarted(
    sessionId: string,
    turnId: string,
    folder: string,
    signal?: AbortSignal,
  ): Promise<void> {
    try {
      await serial(folder, async () => {
        if (signal?.aborted) throw new Error('The snapshot was cancelled.');
        if (!(await git.isGitRepository(folder))) return;
        await git.recordTurnStart(folder, sessionId, turnId, { signal });
      });
    } catch (err) {
      log(`[code-mode] turn start snapshot failed for ${sessionId}: ${errorText(err)}`);
    }
  }

  /** Snapshot the end; the returned promise settles once the snapshot is written. */
  async function turnEnded(
    sessionId: string,
    turnId: string,
    folder: string,
    signal?: AbortSignal,
    req?: SnapshotRequest,
  ): Promise<void> {
    let recorded = false;
    try {
      recorded = await serial(folder, async () => {
        if (signal?.aborted) throw new Error('The snapshot was cancelled.');
        if (!(await git.isGitRepository(folder))) return false;
        return git.recordTurnEnd(folder, sessionId, turnId, { signal });
      });
    } catch (err) {
      log(`[code-mode] turn end snapshot failed for ${sessionId}: ${errorText(err)}`);
    }
    if (recorded && !signal?.aborted) void announce(sessionId, turnId, folder, signal, req);
  }

  /**
   * Push a finished turn to the editor. A cancel can land at any point:
   * before the push it stops it, after it `discard` takes the turn back.
   */
  async function announce(
    sessionId: string,
    turnId: string,
    folder: string,
    signal?: AbortSignal,
    req?: SnapshotRequest,
  ): Promise<void> {
    if (!deps.folderOf(sessionId)) return;
    try {
      const turn = await serial(folder, () => git.readTurn(folder, sessionId, turnId));
      if (!turn || signal?.aborted) return;
      if (req) req.announced = true;
      const pushed = await deps.push(sessionId, { type: 'turnChanges', turn });
      if (!pushed.ok) log(`[code-mode] turn changes not delivered: ${pushed.error}`);
    } catch (err) {
      log(`[code-mode] reading turn changes failed for ${sessionId}: ${errorText(err)}`);
    }
  }

  /**
   * Handle a snapshot request from the bundled server; false for any other
   * message. The reply goes out once the snapshot is written or has failed.
   */
  function discard(req: SnapshotRequest): void {
    serial(req.folder, () =>
      git.deleteTurnSnapshot(req.folder, req.sessionId, req.turnId, req.phase),
    )
      .then(async () => {
        if (!req.announced) return;
        const pushed = await deps.push(req.sessionId, { type: 'turnRemoved', turnId: req.turnId });
        if (!pushed.ok) log(`[code-mode] turn removal not delivered: ${pushed.error}`);
      })
      .catch((err: unknown) => {
        log(`[code-mode] dropping a cancelled snapshot failed: ${errorText(err)}`);
      });
  }

  function cancel(id: string): void {
    const req = requests.get(id);
    if (!req || req.cancelled) return;
    req.cancelled = true;
    req.controller.abort();
    // Still running: it is dropped when it settles. Already done: drop it now.
    if (req.settled) discard(req);
  }

  function track(id: string, req: SnapshotRequest): void {
    requests.set(id, req);
    const settled = [...requests].filter(([, r]) => r.settled);
    for (const [old] of settled.slice(0, Math.max(0, settled.length - SETTLED_REQUESTS_KEPT))) {
      requests.delete(old);
    }
  }

  function handleServerMessage(
    msg: unknown,
    reply: (msg: { type: string; id: string }) => void,
  ): boolean {
    if (!msg || typeof msg !== 'object') return false;
    const m = msg as Record<string, unknown>;
    if (m.type === DESKTOP_RUNNER_IPC_TURN_SNAPSHOT_CANCEL) {
      if (typeof m.id === 'string') cancel(m.id);
      return true;
    }
    if (m.type !== DESKTOP_RUNNER_IPC_TURN_SNAPSHOT) return false;
    const id = typeof m.id === 'string' ? m.id : null;
    if (!id) return true;
    const done = () => reply({ type: DESKTOP_RUNNER_IPC_TURN_SNAPSHOT_RESULT, id });
    const { phase, sessionId, turnId, folder } = m;
    if (
      (phase !== 'start' && phase !== 'end') ||
      !isTurnId(sessionId) ||
      !isTurnId(turnId) ||
      typeof folder !== 'string' ||
      !path.isAbsolute(folder)
    ) {
      log('[code-mode] dropped a malformed turn snapshot request');
      done();
      return true;
    }
    const req: SnapshotRequest = {
      phase,
      sessionId,
      turnId,
      folder,
      controller: new AbortController(),
      settled: false,
      cancelled: false,
      announced: false,
    };
    track(id, req);
    const run =
      phase === 'start'
        ? turnStarted(sessionId, turnId, folder, req.controller.signal)
        : turnEnded(sessionId, turnId, folder, req.controller.signal, req);
    void run.finally(() => {
      req.settled = true;
      if (req.cancelled) discard(req);
      done();
    });
    return true;
  }

  function folderFor<T>(sessionId: string): { ok: true; folder: string } | TurnRequestResult<T> {
    const folder = deps.folderOf(sessionId);
    return folder
      ? { ok: true, folder }
      : {
          ok: false,
          error: 'no-window',
          message: 'The Code mode window for this session is closed.',
        };
  }

  async function turns(sessionId: string): Promise<TurnRequestResult<TurnChangesSummary[]>> {
    const got = folderFor<TurnChangesSummary[]>(sessionId);
    if (!('folder' in got)) return got;
    try {
      const value = await serial(got.folder, async () =>
        (await git.isGitRepository(got.folder)) ? git.listTurns(got.folder, sessionId) : null,
      );
      if (!value) return { ok: false, error: 'not-git', message: NOT_GIT_MESSAGE };
      return { ok: true, value };
    } catch (err) {
      return {
        ok: false,
        error: 'unavailable',
        message: `Could not read the turns: ${errorText(err)}`,
      };
    }
  }

  async function turnFile(
    sessionId: string,
    turnId: string,
    relPath: string,
    at: TurnFileMoment = 'start',
  ): Promise<TurnRequestResult<TurnFileContent>> {
    const got = folderFor<TurnFileContent>(sessionId);
    if (!('folder' in got)) return got;
    try {
      const file = await serial(got.folder, () =>
        git.readTurnFile(got.folder, sessionId, turnId, relPath, at),
      );
      return file
        ? { ok: true, value: file }
        : { ok: false, error: 'no-turn', message: 'That turn is no longer kept.' };
    } catch (err) {
      return {
        ok: false,
        error: 'unavailable',
        message: `Could not read the file: ${errorText(err)}`,
      };
    }
  }

  /**
   * Put a file the turn changed back to its turn-start content. Only files in
   * the turn's own list are touched: a rename restores the old path and
   * removes the new one.
   */
  async function discardFile(
    sessionId: string,
    turnId: string,
    relPath: string,
  ): Promise<TurnRequestResult<null>> {
    const got = folderFor<null>(sessionId);
    if (!('folder' in got)) return got;
    const folder = got.folder;
    try {
      return await serial(folder, async (): Promise<TurnRequestResult<null>> => {
        const turn = await git.readTurn(folder, sessionId, turnId);
        if (!turn) return { ok: false, error: 'no-turn', message: 'That turn is no longer kept.' };
        const change = turn.files.find((f) => f.path === relPath);
        if (!change) {
          return {
            ok: false,
            error: 'bad-request',
            message: `${relPath} did not change in that turn.`,
          };
        }
        // Restore what existed at the start first, then remove what the turn created.
        const restore = change.status === 'renamed' ? change.oldPath! : change.path;
        const paths = change.status === 'renamed' ? [restore, change.path] : [restore];
        for (const p of paths) {
          const target = await resolveTarget(folder, p);
          if (!target.ok) return { ok: false, error: 'bad-request', message: target.error };
          // Only the path the turn created may be deleted: an added file, or a rename's new name.
          const created =
            change.status === 'added' || (change.status === 'renamed' && p === change.path);
          const restored = await git.restoreTurnFile(
            folder,
            sessionId,
            turnId,
            p,
            target.relative,
            created,
          );
          if (!restored.ok) return { ok: false, error: 'bad-request', message: restored.error };
        }
        return { ok: true, value: null };
      });
    } catch (err) {
      return {
        ok: false,
        error: 'unavailable',
        message: `Could not discard the changes: ${errorText(err)}`,
      };
    }
  }

  /** `git init` in the session's folder; a folder that already is a repository is left alone. */
  async function initRepo(sessionId: string): Promise<TurnRequestResult<null>> {
    const got = folderFor<null>(sessionId);
    if (!('folder' in got)) return got;
    const folder = got.folder;
    try {
      await serial(folder, async () => {
        if (!(await git.isGitRepository(folder))) await git.initRepository(folder);
      });
      return { ok: true, value: null };
    } catch (err) {
      return {
        ok: false,
        error: 'unavailable',
        message: `Could not initialize a repository: ${errorText(err)}`,
      };
    }
  }

  return { handleServerMessage, turnStarted, turnEnded, turns, turnFile, discardFile, initRepo };
}

export type TurnChanges = ReturnType<typeof createTurnChanges>;

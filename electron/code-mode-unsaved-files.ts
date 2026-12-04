/**
 * Ask a Code mode window's editor which files are unsaved, optionally saving
 * them first. Used before restarting to install an update.
 *
 * Like the `@` search, a query is a pair: main pushes an `unsavedQuery` event
 * with a fresh `queryId` and the extension answers with `unsavedAnswer`. An
 * editor that is not connected or does not answer in time resolves with an
 * error, so the caller can say it could not check rather than assume clean.
 */
import type { EditorBridgeEventBody, UnsavedAnswer } from './code-mode-editor-protocol.js';
import type { EditorPushResult } from './code-mode-editor-bridge.js';
import type { UnsavedCheck } from './update-restart.js';

/** Saving can wait on format-on-save and slow disks; a plain read answers fast. */
export const UNSAVED_QUERY_TIMEOUT_MS = 5_000;
export const UNSAVED_SAVE_TIMEOUT_MS = 20_000;

export interface UnsavedFilesDeps {
  connected(sessionId: string): boolean;
  push(sessionId: string, body: EditorBridgeEventBody): Promise<EditorPushResult>;
  queryTimeoutMs?: number;
  saveTimeoutMs?: number;
  newId?: () => string;
}

interface Pending {
  sessionId: string;
  resolve(result: UnsavedCheck): void;
  timer: ReturnType<typeof setTimeout>;
}

export function createUnsavedFilesQuery(deps: UnsavedFilesDeps) {
  let seq = 0;
  const newId = deps.newId ?? (() => `u${Date.now().toString(36)}${++seq}`);
  const pending = new Map<string, Pending>();

  function finish(queryId: string, result: UnsavedCheck): void {
    const p = pending.get(queryId);
    if (!p) return;
    clearTimeout(p.timer);
    pending.delete(queryId);
    p.resolve(result);
  }

  return {
    query(sessionId: string, save: boolean): Promise<UnsavedCheck> {
      if (!deps.connected(sessionId)) {
        return Promise.resolve({ ok: false, error: 'The editor is not connected.' });
      }
      const timeoutMs = save
        ? (deps.saveTimeoutMs ?? UNSAVED_SAVE_TIMEOUT_MS)
        : (deps.queryTimeoutMs ?? UNSAVED_QUERY_TIMEOUT_MS);
      return new Promise((resolve) => {
        const queryId = newId();
        const timer = setTimeout(
          () => finish(queryId, { ok: false, error: 'The editor did not answer.' }),
          timeoutMs,
        );
        timer.unref?.();
        pending.set(queryId, { sessionId, resolve, timer });
        void deps
          .push(sessionId, { type: 'unsavedQuery', query: { queryId, save } })
          .then((pushed) => {
            if (!pushed.ok) finish(queryId, { ok: false, error: pushed.error });
          })
          .catch(() => finish(queryId, { ok: false, error: 'The editor is not connected.' }));
      });
    },
    /** The extension's answer. False when no query from that session waits for it. */
    answer(sessionId: string, answer: UnsavedAnswer): boolean {
      const p = pending.get(answer.queryId);
      if (!p || p.sessionId !== sessionId) return false;
      finish(answer.queryId, { ok: true, files: answer.files });
      return true;
    },
  };
}

export type UnsavedFilesQuery = ReturnType<typeof createUnsavedFilesQuery>;

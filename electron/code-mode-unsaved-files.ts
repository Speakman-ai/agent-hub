/**
 * Ask a Code mode window's editor which files are unsaved, optionally saving
 * them first. Used before restarting to install an update, closing a Code
 * mode window and quitting.
 *
 * Like the `@` search, a query is a pair: main pushes an `unsavedQuery` event
 * with a fresh `queryId` and the extension answers with `unsavedAnswer`. An
 * editor that is not connected or does not answer in time resolves with an
 * error, so the caller can say it could not check rather than assume clean.
 */
import type { EditorBridgeEventBody, UnsavedAnswer } from './code-mode-editor-protocol.js';
import type { EditorPushResult } from './code-mode-editor-bridge.js';
import type { EditorUnsaved, UnsavedCheck } from './update-restart.js';

/** Saving can wait on format-on-save and slow disks; a plain read answers fast. */
export const UNSAVED_QUERY_TIMEOUT_MS = 5_000;
export const UNSAVED_SAVE_TIMEOUT_MS = 20_000;
/** Save As dialogs wait on the person choosing a place for each new file. */
export const UNSAVED_SAVE_AS_TIMEOUT_MS = 10 * 60_000;

export interface UnsavedFilesDeps {
  connected(sessionId: string): boolean;
  push(sessionId: string, body: EditorBridgeEventBody): Promise<EditorPushResult>;
  queryTimeoutMs?: number;
  saveTimeoutMs?: number;
  saveAsTimeoutMs?: number;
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
    /** With `untitled`, saving also offers Save As for new files (see `UnsavedQuery`). */
    query(
      sessionId: string,
      save: boolean,
      opts: { untitled?: boolean } = {},
    ): Promise<UnsavedCheck> {
      const untitled = save && opts.untitled === true;
      if (!deps.connected(sessionId)) {
        return Promise.resolve({ ok: false, error: 'The editor is not connected.' });
      }
      const timeoutMs = untitled
        ? (deps.saveAsTimeoutMs ?? UNSAVED_SAVE_AS_TIMEOUT_MS)
        : save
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
          .push(sessionId, {
            type: 'unsavedQuery',
            query: untitled ? { queryId, save, untitled: true } : { queryId, save },
          })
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

export type UnsavedChoice = 'save' | 'discard' | 'cancel';

export interface UnsavedEditorsDeps {
  /** The window's unsaved files; with `save`, after saving all it can. */
  unsavedFiles(sessionId: string, save: boolean): Promise<UnsavedCheck>;
  ask: {
    /** Files are unsaved. `discard` goes on without saving; not every caller offers it. */
    unsaved(editors: EditorUnsaved[]): Promise<UnsavedChoice>;
    /** Some editors did not answer, so their unsaved files are unknown. */
    unreachable(count: number): Promise<'continue' | 'cancel'>;
    /** Saving left files unsaved; the caller stops. */
    saveFailed(editors: EditorUnsaved[]): Promise<void>;
  };
}

/**
 * Check the editors of `sessions` for unsaved files once, the one check
 * behind the update restart, closing a Code mode window and quitting.
 * `clean`: nothing unsaved and no dialog shown. `prompted`: a dialog was shown
 * and the person went on (saved, chose not to save, or accepted editors that
 * did not answer). `cancel`: stop. Editors in `acceptedUnreachable` count as
 * clean; ones accepted here are added to it.
 */
export async function checkUnsavedEditors(
  sessions: string[],
  deps: UnsavedEditorsDeps,
  acceptedUnreachable: Set<string> = new Set(),
): Promise<'clean' | 'prompted' | 'cancel'> {
  if (!sessions.length) return 'clean';
  const checks = await Promise.all(
    sessions.map(async (sessionId) => ({
      sessionId,
      check: await deps.unsavedFiles(sessionId, false),
    })),
  );
  const dirty = checks
    .filter((c) => c.check.ok && c.check.files.length)
    .map((c) => ({ sessionId: c.sessionId, files: (c.check as { files: string[] }).files }));
  const unreachable = checks
    .filter((c) => !c.check.ok && !acceptedUnreachable.has(c.sessionId))
    .map((c) => c.sessionId);
  if (!dirty.length && !unreachable.length) return 'clean';
  if (dirty.length) {
    const choice = await deps.ask.unsaved(dirty);
    if (choice === 'cancel') return 'cancel';
    if (choice === 'save') {
      const after = await Promise.all(
        dirty.map(async ({ sessionId }) => ({
          sessionId,
          check: await deps.unsavedFiles(sessionId, true),
        })),
      );
      const left = after
        .map((a) => ({
          sessionId: a.sessionId,
          files: a.check.ok ? a.check.files : ['(the editor did not answer)'],
        }))
        .filter((a) => a.files.length);
      if (left.length) {
        await deps.ask.saveFailed(left);
        return 'cancel';
      }
    }
  }
  if (unreachable.length) {
    if ((await deps.ask.unreachable(unreachable.length)) !== 'continue') return 'cancel';
    for (const id of unreachable) acceptedUnreachable.add(id);
  }
  return 'prompted';
}

/**
 * Closing a Code mode window, or quitting with some open: true when it may go
 * ahead. Save All saves and goes on unless something stayed unsaved; Don't
 * Save goes on; Cancel stops. Editors that do not answer are asked about.
 *
 * `sessions` is read again after every dialog, and every editor is checked
 * again, since time passed while the person answered (a Save As dialog can
 * stay open for minutes): another window may have new edits, or a new window
 * may have opened. Only the files the person chose not to save, in the window
 * they were in, count as decided; anything else asks again. It returns once a
 * full pass needs no dialog.
 */
export function createCodeModeCloseGuard(
  deps: UnsavedEditorsDeps,
): (sessions: () => string[]) => Promise<boolean> {
  return async (sessions) => {
    const discarded = new Map<string, Set<string>>();
    const acceptedUnreachable = new Set<string>();
    const undecided = (sessionId: string, check: UnsavedCheck): UnsavedCheck => {
      const skip = discarded.get(sessionId);
      return check.ok && skip
        ? { ok: true, files: check.files.filter((f) => !skip.has(f)) }
        : check;
    };
    const pass: UnsavedEditorsDeps = {
      unsavedFiles: async (sessionId, save) =>
        undecided(sessionId, await deps.unsavedFiles(sessionId, save)),
      ask: {
        unsaved: async (editors) => {
          const choice = await deps.ask.unsaved(editors);
          if (choice === 'discard') {
            for (const e of editors) {
              const set = discarded.get(e.sessionId) ?? new Set<string>();
              for (const f of e.files) set.add(f);
              discarded.set(e.sessionId, set);
            }
          }
          return choice;
        },
        unreachable: deps.ask.unreachable,
        saveFailed: deps.ask.saveFailed,
      },
    };
    for (;;) {
      const checked = sessions();
      const result = await checkUnsavedEditors(checked, pass, acceptedUnreachable);
      if (result === 'cancel') return false;
      if (result === 'clean' && sessions().every((id) => checked.includes(id))) return true;
    }
  };
}

/**
 * `before-quit` guard: with Code mode editors up, ask about their unsaved
 * files first; Cancel keeps the app open. Returns true when the quit may go
 * ahead now. A confirmed quit is not asked again.
 */
export function createUnsavedQuitGuard(deps: {
  /** Whether any editor could hold unsaved files; false lets the quit through at once. */
  needed(): boolean;
  confirm(): Promise<boolean>;
  quit(): void;
}): (event: { preventDefault(): void }) => boolean {
  let state: 'idle' | 'asking' | 'allowed' = 'idle';
  return (event) => {
    if (state === 'allowed' || (state === 'idle' && !deps.needed())) return true;
    event.preventDefault();
    if (state === 'asking') return false;
    state = 'asking';
    void deps
      .confirm()
      .catch(() => false)
      .then((ok) => {
        if (!ok) {
          state = 'idle';
          return;
        }
        state = 'allowed';
        deps.quit();
      });
    return false;
  };
}

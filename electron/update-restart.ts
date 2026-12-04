/**
 * Restarting to install an update without losing work.
 *
 * Before the app quits to install, two things are checked:
 * - Code mode editors: each open window's extension reports its unsaved files
 *   (and saves them when asked). The person saves or cancels.
 * - Turns running on this machine (typed by the owner or started by
 *   automation for epics, pollers and reviews): the person can wait until they
 *   finish, restart now and stop them, or cancel. Nothing stops a turn
 *   without saying so.
 *
 * When an update is staged it also installs on the next normal quit, so the
 * quit guard asks before a quit would stop a running turn.
 */

export interface RunningTurn {
  sessionId: string;
  name: string | null;
}

export interface EditorUnsaved {
  sessionId: string;
  files: string[];
}

export type UnsavedCheck = { ok: true; files: string[] } | { ok: false; error: string };

export type RestartOutcome = 'installing' | 'waiting' | 'cancelled';

export interface UpdateRestartDeps {
  /** Sessions with an open Code mode window. */
  editorSessions(): string[];
  /** The window's unsaved files; with `save`, after saving all it can. */
  unsavedFiles(sessionId: string, save: boolean): Promise<UnsavedCheck>;
  /** Turns running on this machine. */
  runningTurns(): Promise<RunningTurn[]>;
  ask: {
    unsaved(editors: EditorUnsaved[]): Promise<'save' | 'cancel'>;
    /** Some editors did not answer, so their unsaved files are unknown. */
    unreachable(count: number): Promise<'restart' | 'cancel'>;
    /** Saving left files unsaved; the restart is cancelled. */
    saveFailed(editors: EditorUnsaved[]): Promise<void>;
    /** Turns are running, or `null`: the list could not be read, so some may be. */
    turns(turns: RunningTurn[] | null): Promise<'wait' | 'now' | 'cancel'>;
  };
  /**
   * Resolves once the update can install right away (on macOS, Squirrel has
   * staged it); rejects with the reason it cannot. Awaited before the safety
   * checks, never between them and `install`.
   */
  installable?(): Promise<void>;
  /** The update could not be made ready; nothing was stopped. */
  notInstallable?(message: string): Promise<void>;
  /** Stop code-server and the rest cleanly, then quit and install. No waiting for anything else. */
  install(): Promise<void>;
  onWaiting?(waiting: boolean): void;
  log(line: string): void;
  pollMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

/** How often to look again while waiting for turns to finish. */
export const TURN_WAIT_POLL_MS = 15_000;

export function createUpdateRestart(deps: UpdateRestartDeps) {
  const pollMs = deps.pollMs ?? TURN_WAIT_POLL_MS;
  const setTimer =
    deps.setTimer ??
    ((fn: () => void, ms: number) => {
      const t = setTimeout(fn, ms);
      t.unref?.();
      return t;
    });
  const clearTimer =
    deps.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));

  let waitTimer: unknown = null;
  let waiting = false;
  // Bumped when a wait starts or ends and when a restart is cancelled. Every
  // step re-checks it after each await, so a cancel during a lookup or dialog
  // stops that attempt from installing or polling again.
  let gen = 0;
  let busy = false;

  function setWaiting(on: boolean): void {
    if (waitTimer !== null) clearTimer(waitTimer);
    waitTimer = null;
    waiting = on;
    gen++;
    deps.onWaiting?.(on);
  }

  /**
   * Check the editors once. `clean`: nothing unsaved and no dialog shown.
   * `prompted`: a dialog was shown and the person went on (saved, or accepted
   * editors that did not answer), so the caller checks everything again.
   * `cancel`: stop. Editors already accepted as unreachable count as clean.
   */
  async function checkEditors(
    acceptedUnreachable: Set<string>,
  ): Promise<'clean' | 'prompted' | 'cancel'> {
    const sessions = deps.editorSessions();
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
      if ((await deps.ask.unsaved(dirty)) !== 'save') return 'cancel';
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
    if (unreachable.length) {
      if ((await deps.ask.unreachable(unreachable.length)) !== 'restart') return 'cancel';
      for (const id of unreachable) acceptedUnreachable.add(id);
    }
    return 'prompted';
  }

  /** Running turns, or null when the list could not be read (never taken as "none"). */
  async function turnsRunning(): Promise<RunningTurn[] | null> {
    try {
      return await deps.runningTurns();
    } catch (err) {
      deps.log(
        `[updater] could not list running turns: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
  }

  function startWaiting(): RestartOutcome {
    setWaiting(true);
    poll(gen);
    return 'waiting';
  }

  function poll(token: number): void {
    waitTimer = setTimer(() => {
      waitTimer = null;
      void (async () => {
        // Cheap check first, so editors are not asked while turns still run.
        const turns = await turnsRunning();
        if (token !== gen) return;
        if (turns === null || turns.length) {
          poll(token);
          return;
        }
        await attempt(token, true);
      })();
    }, pollMs);
  }

  /**
   * Install only after one full pass, editors then turns, shows no dialog.
   * Any dialog means time passed (an editor may have new edits, a turn may
   * have started), so both are checked again. What the person already agreed
   * to (turns to stop, editors that do not answer) is remembered, so the loop
   * ends once nothing new appears. While waiting (`fromWait`), running or
   * unknown turns resume the wait instead of asking.
   */
  async function attempt(token: number, fromWait: boolean): Promise<RestartOutcome> {
    // Any wait after the last check would let edits or turns slip in, so the
    // one slow precondition (staging) comes first.
    if (deps.installable) {
      try {
        await deps.installable();
      } catch (err) {
        if (token !== gen) return 'cancelled';
        if (fromWait) setWaiting(false);
        const message = err instanceof Error ? err.message : String(err);
        deps.log(`[updater] not restarting: ${message}`);
        await deps.notInstallable?.(message);
        return 'cancelled';
      }
      if (token !== gen) return 'cancelled';
    }
    const acceptedUnreachable = new Set<string>();
    // Sessions the person agreed to stop with Restart now; 'any' when they
    // agreed without a list (the lookup failed).
    let acceptedTurns: Set<string> | 'any' = new Set();
    const stop = (outcome: RestartOutcome): RestartOutcome => {
      if (fromWait && outcome === 'cancelled' && token === gen) setWaiting(false);
      return outcome;
    };
    for (;;) {
      const editors = await checkEditors(acceptedUnreachable);
      if (token !== gen) return 'cancelled';
      if (editors === 'cancel') return stop('cancelled');
      const turns = await turnsRunning();
      if (token !== gen) return 'cancelled';
      const unaccepted =
        acceptedTurns === 'any'
          ? []
          : turns === null
            ? null
            : turns.filter((t) => !(acceptedTurns as Set<string>).has(t.sessionId));
      if (unaccepted !== null && unaccepted.length === 0) {
        if (editors === 'prompted') continue;
        if (fromWait) setWaiting(false);
        if (turns?.length || acceptedTurns === 'any') {
          deps.log('[updater] restarting now; stopping the running turns the person accepted');
        } else if (fromWait) {
          deps.log('[updater] running turns finished, restarting to install');
        }
        await deps.install();
        return 'installing';
      }
      if (fromWait) {
        poll(token);
        return 'waiting';
      }
      const choice = await deps.ask.turns(turns);
      if (token !== gen) return 'cancelled';
      if (choice === 'cancel') return 'cancelled';
      if (choice === 'wait') {
        deps.log('[updater] restart waits for the running turns to finish');
        return startWaiting();
      }
      if (turns === null) acceptedTurns = 'any';
      else for (const t of turns) (acceptedTurns as Set<string>).add(t.sessionId);
    }
  }

  return {
    async restart(): Promise<RestartOutcome> {
      if (waiting) return 'waiting';
      if (busy) return 'cancelled';
      busy = true;
      try {
        return await attempt(gen, false);
      } finally {
        busy = false;
      }
    },
    /** Stop waiting for turns; the update stays ready. */
    cancelWait(): void {
      if (!waiting) return;
      setWaiting(false);
    },
    waiting: (): boolean => waiting,
  };
}

export type UpdateRestart = ReturnType<typeof createUpdateRestart>;

/**
 * `before-quit` guard for a normal quit while an update is staged (it installs
 * on that quit). With turns running here, ask first; Cancel keeps the app
 * open. When the list cannot be read it asks too (`null`), since turns may
 * be running. Returns true when the quit may go ahead now.
 */
export function createUpdateQuitGuard(deps: {
  staged(): boolean;
  runningTurns(): Promise<RunningTurn[]>;
  confirmQuit(turns: RunningTurn[] | null): Promise<boolean>;
  quit(): void;
}): (event: { preventDefault(): void }) => boolean {
  let state: 'idle' | 'asking' | 'allowed' = 'idle';
  const list = async (): Promise<RunningTurn[] | null> => {
    try {
      return await deps.runningTurns();
    } catch {
      return null;
    }
  };
  return (event) => {
    if (state === 'allowed' || !deps.staged()) return true;
    event.preventDefault();
    if (state === 'asking') return false;
    state = 'asking';
    void (async () => {
      // Read the list again after each answer: a turn that started while the
      // dialog was open was not part of what the person agreed to stop.
      let accepted: Set<string> | 'any' = new Set();
      for (;;) {
        const turns = await list();
        const unaccepted =
          accepted === 'any'
            ? []
            : turns === null
              ? null
              : turns.filter((t) => !(accepted as Set<string>).has(t.sessionId));
        if (unaccepted !== null && unaccepted.length === 0) break;
        if (!(await deps.confirmQuit(turns))) {
          state = 'idle';
          return;
        }
        if (turns === null) accepted = 'any';
        else for (const t of turns) (accepted as Set<string>).add(t.sessionId);
      }
      state = 'allowed';
      deps.quit();
    })();
    return false;
  };
}

/** "a.ts, b.ts and 3 more" for a dialog. */
export function summarizeNames(names: string[], max = 5): string {
  if (names.length <= max) return names.join(', ');
  return `${names.slice(0, max).join(', ')} and ${names.length - max} more`;
}

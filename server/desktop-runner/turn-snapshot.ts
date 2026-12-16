/**
 * Turn snapshots for Code mode's Agent changes view, asked of Electron main
 * by the desktop app's bundled server.
 *
 * `createTurnSnapshotter` sends one start or end request over the fork IPC
 * channel and waits for main's answer. It never fails a turn: no answer in
 * time, or no IPC, only means the view misses that turn. A timed-out request
 * is cancelled in main so a snapshot taken after the turn moved on never counts.
 *
 * `createLocalTurnSnapshots` brackets ordinary local chat turns with those
 * requests. A turn's end is taken when its CLI stops, and a session's next
 * turn takes its start only after that, so each turn's list holds its own edits.
 */
import { randomUUID } from 'node:crypto';
import {
  DESKTOP_RUNNER_IPC_TURN_SNAPSHOT,
  DESKTOP_RUNNER_IPC_TURN_SNAPSHOT_CANCEL,
  type DesktopRunnerTurnSnapshotRequest,
} from '../../shared/utils/desktopRunnerProtocol.js';

export type TurnSnapshotPhase = 'start' | 'end';

export type TurnSnapshotMessage =
  | DesktopRunnerTurnSnapshotRequest
  | { type: typeof DESKTOP_RUNNER_IPC_TURN_SNAPSHOT_CANCEL; id: string };

export type SnapshotTurnFn = (
  phase: TurnSnapshotPhase,
  sessionId: string,
  turnId: string,
  folder: string | null,
) => Promise<void>;

export interface TurnSnapshotterDeps {
  send(msg: TurnSnapshotMessage): void;
  /** How long a turn waits for main before going on without the snapshot (default 15 s). */
  timeoutMs?: number;
  logger?: { warn: (m: string) => void };
}

export function createTurnSnapshotter(deps: TurnSnapshotterDeps) {
  const timeoutMs = deps.timeoutMs ?? 15_000;
  const logger = deps.logger ?? { warn: (m: string) => console.warn(m) };
  const pending = new Map<string, () => void>();

  const snapshot: SnapshotTurnFn = (phase, sessionId, turnId, folder) => {
    if (!folder) return Promise.resolve();
    const id = randomUUID();
    return new Promise<void>((resolve) => {
      const settle = () => {
        clearTimeout(timer);
        pending.delete(id);
        resolve();
      };
      const timer = setTimeout(() => {
        logger.warn(`[desktop-runner] turn ${phase} snapshot timed out for ${sessionId}`);
        settle();
        // The turn goes on now, so whatever main captures from here could hold
        // the agent's edits: main stops the snapshot and drops what it wrote.
        try {
          deps.send({ type: DESKTOP_RUNNER_IPC_TURN_SNAPSHOT_CANCEL, id });
        } catch (err) {
          logger.warn(`[desktop-runner] turn snapshot cancel failed: ${(err as Error).message}`);
        }
      }, timeoutMs);
      pending.set(id, settle);
      try {
        deps.send({ type: DESKTOP_RUNNER_IPC_TURN_SNAPSHOT, id, phase, sessionId, turnId, folder });
      } catch (err) {
        logger.warn(`[desktop-runner] turn snapshot IPC failed: ${(err as Error).message}`);
        settle();
      }
    });
  };

  return {
    snapshot,
    /** Main answered request `id` (DESKTOP_RUNNER_IPC_TURN_SNAPSHOT_RESULT). */
    resolve(id: string): void {
      pending.get(id)?.();
    },
  };
}

export type TurnSnapshotter = ReturnType<typeof createTurnSnapshotter>;

export interface LocalTurnSnapshot {
  /** Take the end snapshot once the turn's CLI has stopped. Only the first call does anything. */
  end(): Promise<void>;
}

interface OpenTurn {
  /** Settles once the end snapshot was answered. */
  done: Promise<void>;
}

export interface LocalTurnSnapshotsOptions {
  /**
   * How long a new turn waits for the session's previous turn to close
   * before starting anyway (default 15 s). Chat queues a session's turns
   * behind the running CLI, so this only bounds an unexpected overlap.
   */
  previousTurnWaitMs?: number;
  logger?: { warn: (m: string) => void };
}

export function createLocalTurnSnapshots(
  snapshot: SnapshotTurnFn,
  opts: LocalTurnSnapshotsOptions = {},
) {
  const waitMs = opts.previousTurnWaitMs ?? 15_000;
  const logger = opts.logger ?? { warn: (m: string) => console.warn(m) };
  // The latest turn per session, until its end snapshot is answered.
  const open = new Map<string, OpenTurn>();

  /** Wait for `turn` to finish, at most `waitMs`. False when it is still running. */
  function waitFor(turn: OpenTurn): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), waitMs);
      timer.unref?.();
      void turn.done.then(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  /**
   * Snapshot `folder` before a local turn's CLI starts. A turn still open in
   * the session is never ended early: its CLI may still be writing, and its
   * own close takes its end snapshot. The new turn waits for that end, so
   * the previous turn's edits are not attributed to it.
   */
  async function begin(
    sessionId: string,
    turnId: string,
    folder: string,
  ): Promise<LocalTurnSnapshot> {
    const previous = open.get(sessionId);
    let finish!: () => void;
    const turn: OpenTurn = { done: new Promise<void>((r) => (finish = r)) };
    open.set(sessionId, turn);
    if (previous && !(await waitFor(previous))) {
      // Two CLIs run in one folder now; both turns are kept (their refs are
      // keyed by turn id) and both lists may show the overlap.
      logger.warn(
        `[desktop-runner] turn ${turnId} starts while the previous turn in ${sessionId} runs`,
      );
    }
    await snapshot('start', sessionId, turnId, folder);
    let ended: Promise<void> | null = null;
    return {
      end: () => {
        ended ??= snapshot('end', sessionId, turnId, folder).then(() => {
          if (open.get(sessionId) === turn) open.delete(sessionId);
          finish();
        });
        return ended;
      },
    };
  }

  return {
    begin,
    /** Session ids with a turn whose end snapshot is not answered yet (tests). */
    openSessions: () => [...open.keys()],
  };
}

export type LocalTurnSnapshots = ReturnType<typeof createLocalTurnSnapshots>;

/** A multi-agent participant's share of the round's snapshot pair. */
export interface MultiAgentTurnSnapshotHold {
  /** The participant's CLI stopped. Only the first call does anything. */
  release(): Promise<void>;
}

export interface MultiAgentTurnSnapshot {
  /**
   * Call before a participant's CLI spawns in `folder`. The first hold takes
   * the start snapshot; later ones wait for it. Null when nothing is taken
   * (no snapshots on this server, a different folder, or the round is closed).
   */
  hold(folder: string): Promise<MultiAgentTurnSnapshotHold | null>;
  /** The round is over. The end snapshot waits for every held CLI to stop. */
  close(): Promise<void>;
}

/**
 * One snapshot pair around a whole multi-agent session turn, from the first
 * participant's spawn to the last participant's exit. Participants share the
 * session folder and the executor's CLI can still run while the next advisor
 * reviews, so per-participant pairs would overlap on one folder and each list
 * would show the others' edits.
 */
export function createMultiAgentTurnSnapshot(
  begin: (folder: string) => Promise<LocalTurnSnapshot> | null,
  opts: { logger?: { warn: (m: string) => void } } = {},
): MultiAgentTurnSnapshot {
  const logger = opts.logger ?? { warn: (m: string) => console.warn(m) };
  let folder: string | null = null;
  let started: Promise<LocalTurnSnapshot | null> | null = null;
  let holds = 0;
  let closed = false;
  let ended: Promise<void> | null = null;

  const endIfIdle = (): Promise<void> => {
    if (closed && holds === 0 && started) {
      const s = started;
      ended ??= s.then((snap) => snap?.end());
    }
    return ended ?? Promise.resolve();
  };

  return {
    async hold(f) {
      if (closed) return null;
      if (folder === null) {
        folder = f;
        const begun = begin(f);
        started = begun ? begun : Promise.resolve(null);
      } else if (f !== folder) {
        logger.warn(
          `[desktop-runner] multi-agent participant runs in ${f}, not ${folder}; not snapshotted`,
        );
        return null;
      }
      // Counted before the start settles so a close meanwhile cannot end early.
      holds++;
      const snap = await started;
      let released = false;
      const release = () => {
        if (released) return Promise.resolve();
        released = true;
        holds--;
        return endIfIdle();
      };
      if (!snap) {
        void release();
        return null;
      }
      return { release };
    },
    close() {
      closed = true;
      return endIfIdle();
    },
  };
}

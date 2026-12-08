/**
 * Terminal for desktop-run sessions: the cloud terminal WebSocket talks to a
 * shell on the owner's machine instead of a Hub pty.
 *
 * `createDesktopRunnerPtyHost` has the same `attach` / `get` shape as the
 * Hub's pty host, so the terminal WebSocket needs no new frames. Attach sends
 * `pty-open`; the runner answers with the current screen as its first
 * `pty-data`, so the first viewer's snapshot is empty. Viewers that join an
 * open terminal get the recent output kept here as their snapshot, so the
 * runner never re-sends a screen that would reach every viewer. When the
 * last viewer detaches the Hub sends `pty-close`; the shell itself keeps
 * running on the machine.
 *
 * `routeDesktopPtyHost` picks this host for desktop-run sessions and the
 * Hub's own host for everything else.
 */
import type { PtySessionAttachResult, PtySessionExit } from '../terminal/pty-session.js';
import type { TerminalPtyHost } from '../terminal/terminal-websocket.js';
import type { DesktopRunnerRegistry, RunnerPtyFrame } from './registry.js';

export interface DesktopPtyTarget {
  userId: string;
  machineId: string;
  machineName: string;
  remoteProjectId: string;
}

interface Viewer {
  id: string;
  onData: (data: string) => void;
}

interface SessionState {
  target: DesktopPtyTarget;
  viewers: Map<string, Viewer>;
  exitListeners: Set<(e: PtySessionExit) => void>;
  /** Recent output, replayed to a viewer that joins an open terminal. */
  replay: string;
}

/** Characters of recent output kept for viewers that join later. */
export const DESKTOP_PTY_REPLAY_CHARS = 256 * 1024;

function decode(data: string): string {
  return Buffer.from(data, 'base64').toString('utf8');
}

function encode(data: string): string {
  return Buffer.from(data, 'utf8').toString('base64');
}

export function createDesktopRunnerPtyHost(deps: {
  registry: DesktopRunnerRegistry;
  /** The runner target for a desktop-run session, or null. */
  resolve: (sessionId: string) => DesktopPtyTarget | null;
}): TerminalPtyHost & { has(sessionId: string): boolean } {
  const { registry } = deps;
  const sessions = new Map<string, SessionState>();

  const end = (sessionId: string, state: SessionState, exit: PtySessionExit) => {
    if (sessions.get(sessionId) !== state) return;
    sessions.delete(sessionId);
    for (const cb of [...state.exitListeners]) cb(exit);
  };

  registry.on(
    'pty',
    ({
      userId,
      machineId,
      frame,
    }: {
      userId: string;
      machineId: string;
      frame: RunnerPtyFrame;
    }) => {
      const state = sessions.get(frame.sessionId);
      if (!state || state.target.userId !== userId || state.target.machineId !== machineId) return;
      if (frame.type === 'pty-data') {
        const text = decode(frame.data);
        state.replay = (state.replay + text).slice(-DESKTOP_PTY_REPLAY_CHARS);
        for (const v of state.viewers.values()) v.onData(text);
      } else if (frame.type === 'pty-exit') {
        end(frame.sessionId, state, {
          exitCode: frame.exitCode ?? 0,
          ...(frame.signal == null ? {} : { signal: frame.signal }),
        });
      } else {
        for (const v of state.viewers.values()) v.onData(`\r\n${frame.message}\r\n`);
        end(frame.sessionId, state, { exitCode: 1 });
      }
    },
  );

  registry.on('disconnect', (info) => {
    for (const [sessionId, state] of [...sessions]) {
      if (state.target.userId !== info.userId || state.target.machineId !== info.machineId) {
        continue;
      }
      for (const v of state.viewers.values()) {
        v.onData(`\r\n${info.machineName} disconnected.\r\n`);
      }
      end(sessionId, state, { exitCode: 1 });
    }
  });

  return {
    has: (sessionId) => deps.resolve(sessionId) !== null,

    async attach(sessionId, viewer): Promise<PtySessionAttachResult> {
      const target = deps.resolve(sessionId);
      if (!target) throw new Error('This session does not run on a desktop machine.');
      const existing = sessions.get(sessionId);
      let snapshot = '';
      if (existing) {
        // Already open: the runner's screen snapshot would reach every viewer,
        // so the joining one gets the recent output kept here instead.
        if (!registry.getRunner(target.userId, target.machineId)) {
          throw new Error(`Offline: ${target.machineName} is not connected.`);
        }
        snapshot = existing.replay;
        existing.viewers.set(viewer.id, { id: viewer.id, onData: viewer.onData });
      } else {
        // The runner answers pty-open with the current screen as its first data.
        const sent = registry.sendPty(target.userId, target.machineId, {
          type: 'pty-open',
          sessionId,
          remoteProjectId: target.remoteProjectId,
          cols: viewer.cols,
          rows: viewer.rows,
        });
        if (!sent) throw new Error(`Offline: ${target.machineName} is not connected.`);
        sessions.set(sessionId, {
          target,
          viewers: new Map([[viewer.id, { id: viewer.id, onData: viewer.onData }]]),
          exitListeners: new Set(),
          replay: '',
        });
      }
      const owned = sessions.get(sessionId)!;
      return {
        snapshot,
        detach: () => {
          owned.viewers.delete(viewer.id);
          if (owned.viewers.size > 0 || sessions.get(sessionId) !== owned) return;
          sessions.delete(sessionId);
          registry.sendPty(target.userId, target.machineId, { type: 'pty-close', sessionId });
        },
      };
    },

    get(sessionId) {
      const state = sessions.get(sessionId);
      if (!state) return undefined;
      const { userId, machineId } = state.target;
      return {
        write: (data: string) =>
          registry.sendPty(userId, machineId, { type: 'pty-data', sessionId, data: encode(data) }),
        resize: (_viewerId: string, cols: number, rows: number) => {
          registry.sendPty(userId, machineId, { type: 'pty-resize', sessionId, cols, rows });
        },
        onExit: (cb: (e: PtySessionExit) => void) => {
          state.exitListeners.add(cb);
          return () => {
            state.exitListeners.delete(cb);
          };
        },
      };
    },
  };
}

/**
 * Who may open a desktop-run session's terminal: its signed-in owner, from the
 * desktop app on the machine the session runs on. Messages may come from any
 * of the owner's devices; the shell stays with the machine, like Code mode.
 * The machine id is client-claimed, so ownership is the security check.
 * Agent credentials never qualify: the global key has no user, and a spawn
 * key carries the owner's id but is held by an agent.
 */
export function mayAttachDesktopTerminal(
  target: { machineId: string },
  ownerUserId: string | null,
  caller: {
    userId: string | null;
    viaApiKey: boolean;
    viaSpawnKey?: boolean;
    machineId: string | null;
  },
): boolean {
  return (
    !caller.viaApiKey &&
    !caller.viaSpawnKey &&
    !!caller.userId &&
    caller.userId === ownerUserId &&
    caller.machineId === target.machineId
  );
}

/** Desktop-run sessions use `desktop`; every other session uses `local`. */
export function routeDesktopPtyHost(
  local: TerminalPtyHost,
  desktop: TerminalPtyHost & { has(sessionId: string): boolean },
): TerminalPtyHost {
  return {
    attach: (sessionId, viewer) =>
      desktop.has(sessionId) ? desktop.attach(sessionId, viewer) : local.attach(sessionId, viewer),
    get: (sessionId) => (desktop.has(sessionId) ? desktop.get(sessionId) : local.get(sessionId)),
  };
}

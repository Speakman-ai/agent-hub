/**
 * The Hub's view of desktop-run sessions' local previews.
 *
 * A desktop-run session's app runs on the owner's machine, so the Hub never
 * boots a preview for it on its own host. Instead the runner reports which
 * ports the session's folder listens on and the state of a dev server it
 * started (`preview-status` frames). This module checks each report came
 * from the session's own machine and owner, keeps the latest one, and turns
 * it into the same `agenthub_preview` event the pane already renders, with
 * `fullUrl: http://localhost:<port>` and a `runsOn` marker so the client
 * shows it only inside the desktop app on that machine.
 *
 * Start, stop and watch go the other way as runner frames. Everything here
 * is owner-only, like turns and terminals.
 */
import type {
  LocalDevServerSpec,
  RunnerPreviewStatusFrame,
} from '../../shared/utils/desktopRunnerProtocol.js';
import {
  localPreviewOriginForPort,
  localPreviewPort,
  parseLocalDevServerSpec,
} from '../../shared/utils/desktopRunnerProtocol.js';
import type { DevServerConfig } from '../dev-server-config.js';
import type { SessionRow } from '../types.js';
import { isDevServerConfigured } from '../dev-server-config.js';
import type { DesktopRunnerRegistry, PreviewSendResult } from './registry.js';
import { desktopRunnerTarget, machineLabel, type DesktopRunnerTarget } from './session-runner.js';

type RunnerSessionRow = Pick<
  SessionRow,
  'id' | 'runner_kind' | 'runner_machine_id' | 'runner_machine_name' | 'deleted_at'
>;

export interface DesktopPreviewHubDeps {
  registry: DesktopRunnerRegistry;
  getSession(sessionId: string): RunnerSessionRow | undefined;
  ownerOf(sessionId: string): string | null;
  broadcast(data: Record<string, unknown>): void;
  /** The project's configured dev-server port for the session, to pick the primary port. */
  preferredPort?: (sessionId: string) => number | null;
}

export interface LocalPreviewPort {
  internalPort: number;
  label: string;
  primary: boolean;
  url: string;
}

interface Stored {
  machineId: string;
  machineName: string | null;
  frame: RunnerPreviewStatusFrame;
}

export type DesktopPreviewActionResult =
  | { ok: true }
  | { ok: false; error: string; statusCode: number };

export function localPreviewUrl(port: number): string {
  return localPreviewOriginForPort(port);
}

/** The runner's dev-server spec from project config: plain env only, never secrets. */
export function localDevServerSpecFromConfig(
  devServer: Partial<DevServerConfig> | null | undefined,
): LocalDevServerSpec | null {
  if (!devServer || !isDevServerConfigured(devServer)) return null;
  const primary = devServer.portMap?.find((p) => p.primary) ?? devServer.portMap?.[0] ?? null;
  return parseLocalDevServerSpec({
    startCommand: devServer.startCommand,
    buildCommand: devServer.buildCommand ?? null,
    cwd: devServer.cwd ?? null,
    env: devServer.env ?? {},
    port: primary?.internalPort ?? null,
  });
}

/** The `agenthub_preview` event for a stored report, or null when nothing is running. */
export function desktopPreviewEvent(
  sessionId: string,
  stored: Stored,
  preferredPort: number | null,
): Record<string, unknown> | null {
  const { frame } = stored;
  const runsOn = { machineId: stored.machineId, machineName: stored.machineName };
  const base = {
    type: 'agenthub_preview',
    sessionId,
    previewId: `local:${sessionId}`,
    target: 'client',
    route: '/',
    logTail: frame.logTail,
    screenshotPath: null,
    runsOn,
  };
  const primary = localPreviewPort(frame.ports, preferredPort);
  if (primary !== null) {
    const ports: LocalPreviewPort[] = frame.ports.map((p) => ({
      internalPort: p,
      label: 'localhost',
      primary: p === primary,
      url: localPreviewUrl(p),
    }));
    return {
      ...base,
      kind: 'preview',
      fullUrl: localPreviewUrl(primary),
      previewUrl: localPreviewUrl(primary),
      port: primary,
      ports,
    };
  }
  if (frame.server === 'starting') {
    return { ...base, kind: 'preview_starting', previewUrl: '' };
  }
  if (frame.server === 'failed') {
    return { ...base, kind: 'preview_failed', error: frame.message || 'The dev server failed.' };
  }
  return null;
}

function refusal(
  result: PreviewSendResult,
  target: DesktopRunnerTarget,
): DesktopPreviewActionResult {
  const name = machineLabel(target);
  switch (result) {
    case 'sent':
      return { ok: true };
    case 'offline':
      return {
        ok: false,
        statusCode: 409,
        error: `Offline: ${name} is not connected. Open the Agent Hub desktop app on that machine and try again.`,
      };
    case 'not_linked':
      return { ok: false, statusCode: 409, error: `${name} has no folder linked to this project.` };
    case 'unsupported':
      return {
        ok: false,
        statusCode: 409,
        error: `The Agent Hub desktop app on ${name} is too old to run previews. Update it and try again.`,
      };
  }
}

export function createDesktopPreviewHub(deps: DesktopPreviewHubDeps) {
  const states = new Map<string, Stored>();

  function preferred(sessionId: string): number | null {
    try {
      return deps.preferredPort?.(sessionId) ?? null;
    } catch {
      return null;
    }
  }

  function eventFor(sessionId: string): Record<string, unknown> | null {
    const stored = states.get(sessionId);
    return stored ? desktopPreviewEvent(sessionId, stored, preferred(sessionId)) : null;
  }

  /** The session's runner target and owner when `userId` may act on it, else null. */
  function owned(sessionId: string, userId?: string | null) {
    const session = deps.getSession(sessionId);
    if (!session || session.deleted_at) return null;
    const target = desktopRunnerTarget(session);
    if (!target) return null;
    const owner = deps.ownerOf(sessionId);
    if (!owner || (userId !== undefined && userId !== owner)) return null;
    return { target, owner };
  }

  const onPreview = ({
    userId,
    machineId,
    frame,
  }: {
    userId: string;
    machineId: string;
    frame: RunnerPreviewStatusFrame;
  }) => {
    // A runner may only report on sessions that run on it, for its own user.
    const ok = owned(frame.sessionId, userId);
    if (!ok || ok.target.machineId !== machineId) return;
    const before = eventFor(frame.sessionId);
    states.set(frame.sessionId, {
      machineId,
      machineName: ok.target.machineName,
      frame,
    });
    const after = eventFor(frame.sessionId);
    if (after) deps.broadcast(after);
    else if (before) {
      deps.broadcast({
        type: 'agenthub_preview',
        kind: 'preview_stopped',
        sessionId: frame.sessionId,
      });
    }
  };

  const onDisconnect = (info: { userId: string; machineId: string }) => {
    for (const [sessionId, stored] of [...states]) {
      if (stored.machineId !== info.machineId) continue;
      if (deps.ownerOf(sessionId) !== info.userId) continue;
      // The machine reconnected under a new connection already: keep it.
      if (deps.registry.getRunner(info.userId, info.machineId)) continue;
      states.delete(sessionId);
      deps.broadcast({ type: 'agenthub_preview', kind: 'preview_stopped', sessionId });
    }
  };

  deps.registry.on('preview', onPreview);
  deps.registry.on('disconnect', onDisconnect);

  return {
    /** True when the session runs on a desktop machine (its preview is never on this host). */
    handles(sessionId: string): boolean {
      return desktopRunnerTarget(deps.getSession(sessionId)) !== null;
    },
    /**
     * The current preview event for `GET /preview/state`. Also renews the
     * runner's watch lease, since a client asking means the pane is open.
     */
    stateEvent(
      sessionId: string,
      userId: string | null,
      remoteProjectId: string | null,
    ): Record<string, unknown> | null {
      const ok = owned(sessionId, userId);
      if (!ok) return null;
      if (remoteProjectId) {
        deps.registry.sendPreview(ok.owner, ok.target.machineId, {
          type: 'preview-watch',
          sessionId,
          remoteProjectId,
        });
      }
      return eventFor(sessionId);
    },
    start(
      sessionId: string,
      userId: string | null,
      remoteProjectId: string,
      devServer: Partial<DevServerConfig> | null | undefined,
    ): DesktopPreviewActionResult {
      const ok = owned(sessionId, userId);
      if (!ok) return { ok: false, statusCode: 404, error: 'Session not found' };
      const spec = localDevServerSpecFromConfig(devServer);
      if (!spec) {
        // Nothing to run: watching still shows an app the user started themselves.
        const watched = deps.registry.sendPreview(ok.owner, ok.target.machineId, {
          type: 'preview-watch',
          sessionId,
          remoteProjectId,
        });
        if (watched !== 'sent') return refusal(watched, ok.target);
        return {
          ok: false,
          statusCode: 400,
          error: `This project has no dev server configured. Start your app in the folder on ${machineLabel(ok.target)} and the preview shows it once it listens on a port.`,
        };
      }
      return refusal(
        deps.registry.sendPreview(ok.owner, ok.target.machineId, {
          type: 'preview-start',
          sessionId,
          remoteProjectId,
          devServer: spec,
        }),
        ok.target,
      );
    },
    stop(sessionId: string, userId: string | null): DesktopPreviewActionResult {
      const ok = owned(sessionId, userId);
      if (!ok) return { ok: false, statusCode: 404, error: 'Session not found' };
      return refusal(
        deps.registry.sendPreview(ok.owner, ok.target.machineId, {
          type: 'preview-stop',
          sessionId,
        }),
        ok.target,
      );
    },
    /** Every stored event, for the WebSocket connect snapshot. */
    eventFor,
    dispose() {
      deps.registry.off('preview', onPreview);
      deps.registry.off('disconnect', onDisconnect);
    },
  };
}

export type DesktopPreviewHub = ReturnType<typeof createDesktopPreviewHub>;

let current: DesktopPreviewHub | null = null;

/** Set at boot (index.ts); routes and the preview start guard read it. */
export function setDesktopPreviewHub(hub: DesktopPreviewHub | null): void {
  current = hub;
}

export function getDesktopPreviewHub(): DesktopPreviewHub | null {
  return current;
}

/**
 * Preview state of a Hub session this machine runs, answered by the local
 * server for its own window.
 *
 * The Hub turns the runner's `preview-status` reports into `agenthub_preview`
 * events for its clients. The desktop app's local window asks the local
 * server instead (the gateway keeps `GET .../preview/state` local), which
 * until now only knew the Hub-side registry and the Hub-style dev-server
 * runtime, neither of which holds the local port detector's answer. So the
 * window never learned the ports, and its 20 s poll even wiped events the
 * Hub had sent. This answers from the detector's snapshot, in the Hub's event
 * shape with this machine as `runsOn`, and refreshes detection on each ask so
 * the ports stay current while the window is open.
 */
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { desktopPreviewEvent } from './hub-preview.js';
import type { LocalPreviewSnapshot } from './local-preview.js';

export interface LocalPreviewMachine {
  machineId: string;
  machineName: string;
}

/** This machine as the desktop runner names it: the id main stores beside the data dir. */
export function readLocalPreviewMachine(
  dataDir: string,
  read: (file: string) => string = (file) => readFileSync(file, 'utf8'),
  hostname: () => string = () => os.hostname(),
): LocalPreviewMachine | null {
  try {
    const parsed = JSON.parse(read(path.join(dataDir, 'desktop-runner.json'))) as {
      machineId?: unknown;
    };
    if (typeof parsed.machineId !== 'string' || !parsed.machineId) return null;
    return { machineId: parsed.machineId, machineName: hostname().slice(0, 255) };
  } catch {
    return null;
  }
}

export interface LocalPreviewStateSource {
  /** Detect now; null when the manager does not track the session. */
  refresh(sessionId: string): Promise<LocalPreviewSnapshot | null>;
  /**
   * Start tracking a Hub session this machine runs, with its project's dev
   * server; true when it is tracked afterwards.
   */
  watchForWindow?: (sessionId: string) => Promise<boolean>;
}

/**
 * The `agenthub_preview` event for a session the local port detector tracks:
 * `undefined` when it does not track the session (the caller falls through to
 * its other sources), `null` when nothing listens, else the event.
 */
export async function localRunnerPreviewEvent(
  sessionId: string,
  source: LocalPreviewStateSource | null | undefined,
  machine: LocalPreviewMachine | null,
): Promise<Record<string, unknown> | null | undefined> {
  if (!source || !machine) return undefined;
  // A session this machine runs gets its watch now when untracked since the
  // server started, so the window's poll keeps detection going without a
  // turn, and learns the project's dev server so the configured primary port
  // wins over the first port found.
  if (source.watchForWindow) await source.watchForWindow(sessionId);
  const snapshot = await source.refresh(sessionId);
  if (!snapshot) return undefined;
  return desktopPreviewEvent(
    sessionId,
    {
      machineId: machine.machineId,
      machineName: machine.machineName,
      frame: {
        type: 'preview-status',
        sessionId,
        ports: snapshot.ports,
        server: snapshot.server,
        message: snapshot.message,
        logTail: snapshot.logTail,
      },
    },
    snapshot.configuredPort,
  );
}

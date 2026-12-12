/**
 * Account > Connections, Apple apps (desktop app on macOS only). Main runs a
 * harmless osascript call against Notes, Calendar or Mail when the person
 * clicks Check access: the first call raises macOS's Automation prompt for
 * Agent Hub, later calls report whether access is on. The last result per app
 * is kept in userData, since macOS cannot be asked without sending an event.
 */
import {
  APPLE_APPS,
  appleApp,
  automationDeniedHelp,
  classifyOsascriptError,
  isAppleAppId,
  type AppleAppId,
  type AppleAppStatus,
} from '../shared/utils/appleAutomation.js';

export const APPLE_AUTOMATION_CHANNELS = {
  status: 'apple-automation:status',
  check: 'apple-automation:check',
} as const;

/** Long enough for the person to answer the macOS prompt. */
const CHECK_TIMEOUT_MS = 120_000;

export interface OsascriptResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface AppleAutomationDeps {
  platform: NodeJS.Platform;
  /** Run `osascript -e <script>`; never a shell. */
  runOsascript(script: string, timeoutMs: number): Promise<OsascriptResult>;
  exists(path: string): boolean;
  readState(): Record<string, unknown> | null;
  writeState(state: Record<string, unknown>): void;
  now(): Date;
}

type Remembered = Pick<AppleAppStatus, 'permission' | 'checkedAt' | 'error'>;

function remembered(deps: AppleAutomationDeps, app: AppleAppId): Remembered {
  const raw = deps.readState()?.[app] as Partial<Remembered> | undefined;
  const permission =
    raw?.permission === 'granted' || raw?.permission === 'denied' ? raw.permission : 'unknown';
  return {
    permission,
    checkedAt: typeof raw?.checkedAt === 'string' ? raw.checkedAt : null,
    error: typeof raw?.error === 'string' ? raw.error : null,
  };
}

function installed(deps: AppleAutomationDeps, app: AppleAppId): boolean {
  return appleApp(app).bundlePaths.some((p) => deps.exists(p));
}

export function appleAppStatus(deps: AppleAutomationDeps, app: AppleAppId): AppleAppStatus {
  return { app, installed: installed(deps, app), ...remembered(deps, app) };
}

export function listAppleAppStatus(deps: AppleAutomationDeps): AppleAppStatus[] {
  return APPLE_APPS.map((a) => appleAppStatus(deps, a.id));
}

export async function checkAppleAppAccess(
  deps: AppleAutomationDeps,
  app: AppleAppId,
): Promise<AppleAppStatus> {
  const meta = appleApp(app);
  if (!installed(deps, app)) {
    return {
      app,
      installed: false,
      ...remembered(deps, app),
      error: `${meta.name} is not installed on this Mac.`,
    };
  }
  const result = await deps.runOsascript(meta.probe, CHECK_TIMEOUT_MS);
  let next: Remembered;
  if (result.code === 0 && !result.timedOut) {
    next = { permission: 'granted', checkedAt: deps.now().toISOString(), error: null };
  } else {
    const outcome = result.timedOut ? 'timeout' : classifyOsascriptError(result.stderr);
    const previous = remembered(deps, app);
    next =
      outcome === 'denied'
        ? {
            permission: 'denied',
            checkedAt: deps.now().toISOString(),
            error: `Agent Hub is not allowed to control ${meta.name}. ${automationDeniedHelp(meta.name)}`,
          }
        : {
            // Only a definite answer changes what we know about permission.
            permission: previous.permission,
            checkedAt: deps.now().toISOString(),
            error:
              outcome === 'timeout'
                ? `${meta.name} did not answer in time. If a macOS prompt is open, answer it and check again.`
                : outcome === 'not_installed'
                  ? `${meta.name} could not be found on this Mac.`
                  : `The check failed: ${result.stderr.trim().split('\n')[0] || 'osascript exited with an error'}`,
          };
  }
  const state = { ...(deps.readState() ?? {}), [app]: next };
  deps.writeState(state);
  return { app, installed: true, ...next };
}

export interface IpcSenderEvent {
  sender: { id: number };
  senderFrame?: { origin?: string } | null;
}

export interface IpcMainLike {
  handle(channel: string, listener: (event: IpcSenderEvent, ...args: unknown[]) => unknown): void;
}

const REFUSED = {
  ok: false as const,
  error: 'Apple app access is only available in the desktop app.',
};
const NOT_MAC = { ok: false as const, error: 'Apple app connections need macOS.' };

/** Only the desktop app's own local UI may call these, and only on macOS. */
export function registerAppleAutomationIpc(opts: {
  ipcMain: IpcMainLike;
  isAllowedSender: (event: IpcSenderEvent) => boolean;
  deps: AppleAutomationDeps;
}): void {
  const { ipcMain, isAllowedSender, deps } = opts;
  ipcMain.handle(APPLE_AUTOMATION_CHANNELS.status, (event) => {
    if (!isAllowedSender(event)) return REFUSED;
    if (deps.platform !== 'darwin') return NOT_MAC;
    return { ok: true as const, apps: listAppleAppStatus(deps) };
  });
  // One check per app at a time: a second click waits for the open prompt.
  const inFlight = new Map<AppleAppId, Promise<AppleAppStatus>>();
  ipcMain.handle(APPLE_AUTOMATION_CHANNELS.check, async (event, payload) => {
    if (!isAllowedSender(event)) return REFUSED;
    if (deps.platform !== 'darwin') return NOT_MAC;
    const app = (payload as { app?: unknown } | null)?.app;
    if (!isAppleAppId(app)) return { ok: false as const, error: 'Unknown app.' };
    let pending = inFlight.get(app);
    if (!pending) {
      pending = checkAppleAppAccess(deps, app).finally(() => inFlight.delete(app));
      inFlight.set(app, pending);
    }
    return { ok: true as const, status: await pending };
  });
}

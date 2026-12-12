/**
 * Apple app connections in the Mac desktop app: Notes, Calendar and Mail,
 * driven by agents through osascript. Shared by Electron main (which runs the
 * access check) and the Account > Connections cards (which show it).
 */
export const APPLE_APPS = [
  {
    id: 'notes',
    name: 'Notes',
    bundlePaths: ['/System/Applications/Notes.app', '/Applications/Notes.app'],
    // Needs Automation permission, changes nothing, and works with no notes.
    probe: 'tell application "Notes" to count folders',
    skill: 'apple-notes',
  },
  {
    id: 'calendar',
    name: 'Calendar',
    bundlePaths: ['/System/Applications/Calendar.app', '/Applications/Calendar.app'],
    probe: 'tell application "Calendar" to count calendars',
    skill: 'apple-calendar',
  },
  {
    id: 'mail',
    name: 'Mail',
    bundlePaths: ['/System/Applications/Mail.app', '/Applications/Mail.app'],
    probe: 'tell application "Mail" to count accounts',
    skill: 'apple-mail',
  },
] as const;

export type AppleAppId = (typeof APPLE_APPS)[number]['id'];

export function isAppleAppId(value: unknown): value is AppleAppId {
  return APPLE_APPS.some((app) => app.id === value);
}

export function appleApp(id: AppleAppId) {
  return APPLE_APPS.find((app) => app.id === id)!;
}

/**
 * Automation permission as last observed. macOS has no way to read it without
 * sending an Apple Event (which may prompt), so it stays `unknown` until the
 * person runs Check access.
 */
export type AppleAutomationPermission = 'granted' | 'denied' | 'unknown';

export interface AppleAppStatus {
  app: AppleAppId;
  /** The app is installed on this Mac. */
  installed: boolean;
  permission: AppleAutomationPermission;
  /** ISO time of the last Check access, or null. */
  checkedAt: string | null;
  /** Plain-language result of the last check when it did not succeed. */
  error: string | null;
}

export type AppleCheckOutcome = 'granted' | 'denied' | 'not_installed' | 'timeout' | 'failed';

/** Classify an osascript failure by its AppleScript error number. */
export function classifyOsascriptError(stderr: string): Exclude<AppleCheckOutcome, 'granted'> {
  // -1743: errAEEventNotPermitted (Automation denied for this app pair).
  if (/-1743\b/.test(stderr) || /not authori[sz]ed to send apple events/i.test(stderr)) {
    return 'denied';
  }
  // -10814 / -1728 on a missing app; "Can't get application" or "can't be found".
  if (/-10814\b/.test(stderr) || /application .* (can.t be found|isn.t found)/i.test(stderr)) {
    return 'not_installed';
  }
  // -1712: errAETimeout (the app did not answer).
  if (/-1712\b/.test(stderr)) return 'timeout';
  return 'failed';
}

/** How to turn Automation back on once it was denied. */
export function automationDeniedHelp(appName: string): string {
  return (
    `Open System Settings > Privacy & Security > Automation, find Agent Hub, ` +
    `and turn on ${appName}. Then click Check access again.`
  );
}

/** What the Electron preload exposes as `window.electronAPI.appleAutomation`. */
export interface AppleAutomationBridge {
  status(): Promise<{ ok: true; apps: AppleAppStatus[] } | { ok: false; error: string }>;
  check(
    app: AppleAppId,
  ): Promise<{ ok: true; status: AppleAppStatus } | { ok: false; error: string }>;
}

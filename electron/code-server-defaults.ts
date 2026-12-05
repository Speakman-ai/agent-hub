/**
 * Agent Hub defaults for the Code mode editor.
 *
 * Our code-server build (editor-build/) already removes what configuration
 * cannot reach: the built-in chat and Copilot entry points, the product name
 * in menus and About, the web walkthrough and the Accounts entry. What is
 * left is upstream behaviour that configuration can change: Restricted Mode on
 * every folder, the welcome page with Coder's ad, code-server in the title,
 * an empty secondary side bar. These tables are what the runtime changes,
 * each with what it hides and why. Every entry was checked by running the
 * pinned build headless with and without it and reading its UI, so a version
 * bump must re-check them: code-server-defaults.test.ts fails until
 * DEFAULTS_VERIFIED_ON matches CODE_SERVER_VERSION.
 *
 * Three layers apply them:
 *
 * - Launch flags, which the user cannot override.
 * - `<user-data-dir>/Machine/settings.json`, code-server's machine settings
 *   file. Its values beat the user's settings.json (only for settings that
 *   are not application scoped) and it is read before the first paint, so
 *   the welcome page never flashes. Agent Hub owns the file and rewrites it
 *   on every start. Enforced settings always go in; a default goes in only
 *   when the user's own settings.json does not set that key, so an explicit
 *   user value wins.
 * - The window's `.code-workspace` file (code-mode-workspace.ts), which
 *   also carries the enforced settings. Workspace settings beat machine
 *   settings, and because every window opens through a workspace file, a
 *   folder's own .vscode/settings.json cannot set a window-scoped setting
 *   such as chat.disableAIFeatures: VS Code applies only resource-scoped
 *   folder settings in a workspace opened from a file. Checked headless on
 *   stock 4.146.0 with a folder setting it false.
 *
 * Defaults contributed by the bundled extension (configurationDefaults) were
 * tried first and rejected: they register after the startup editor is
 * chosen, so a first open still showed the welcome page.
 */
import { promises as fsp } from 'fs';
import path from 'path';
import { parse, type ParseError } from 'jsonc-parser';

/** The code-server build the tables below were checked against. */
export const DEFAULTS_VERIFIED_ON = '4.146.0-ah2';

export interface LaunchFlagDefault {
  /** Argv entries, flag first. */
  argv: string[];
  hides: string;
  why: string;
}

export const DEFAULT_LAUNCH_FLAGS: readonly LaunchFlagDefault[] = [
  {
    argv: ['--disable-workspace-trust'],
    hides: 'Restricted Mode banner, status bar badge and the trust prompt',
    why: 'Code mode only opens a folder the user picked or a session worktree, so every folder is trusted. Passed as a flag so no setting can turn it back on.',
  },
  {
    argv: ['--app-name', 'Agent Hub'],
    hides: 'the name code-server in the page title',
    why: 'Our build renames the product, but the window title still comes from this flag, which defaults to code-server.',
  },
  {
    argv: ['--disable-getting-started-override'],
    hides: "Coder's 'Deploy code-server for your team' card on the welcome page",
    why: 'Ad for Coder; the welcome page itself is also off (workbench.startupEditor).',
  },
];

export interface SettingDefault {
  key: string;
  value: unknown;
  hides: string;
  why: string;
}

/**
 * Applied even when the user's settings.json or the opened folder's
 * .vscode/settings.json says otherwise. Every key must be window scoped or
 * wider, or a folder setting could still override it.
 */
export const ENFORCED_SETTINGS: readonly SettingDefault[] = [
  {
    key: 'chat.disableAIFeatures',
    value: true,
    hides:
      'Copilot chat view and secondary side bar, the Toggle Chat and Agent Status title bar items, the Copilot status bar item, the sign-in prompts, and Copilot inline suggestions',
    why: 'Editor AI in Code mode is bring-your-own-key through Agent Hub, and the agent lives in the Hub panel. Our build already defaults it to true and removes the chat entry points even when it is false; enforced as well so a future build that misses one stays covered. Inline suggestions from other extensions, including our Tab completions, keep working.',
  },
];

/** Applied unless the user's settings.json sets the key. */
export const DEFAULT_SETTINGS: readonly SettingDefault[] = [
  {
    key: 'workbench.startupEditor',
    value: 'none',
    hides: 'the Welcome tab and its walkthroughs on open',
    why: 'Opening Code mode should land on the file explorer.',
  },
  {
    key: 'workbench.welcomePage.walkthroughs.openOnInstall',
    value: false,
    hides: 'walkthroughs that open when an extension is installed',
    why: 'Same as the welcome page; machine scoped, so it only works from this file.',
  },
  {
    key: 'workbench.secondarySideBar.defaultVisibility',
    value: 'hidden',
    hides: 'an empty secondary side bar on a new workspace',
    why: 'Upstream opens it for the chat view; our build has no chat view, and the side bar still opens empty without this.',
  },
  {
    key: 'extensions.ignoreRecommendations',
    value: true,
    hides: 'extension recommendation toasts',
    why: 'Quiet first open; recommendations are still listed in the Extensions view.',
  },
  {
    key: 'workbench.tips.enabled',
    value: false,
    hides: 'tips on the empty editor',
    why: 'Quiet first open.',
  },
];

/**
 * Settings files Agent Hub owns entirely, with a header that says so; the
 * user's own settings go in the User settings tab.
 */
export const MACHINE_SETTINGS_HEADER =
  '// Written by Agent Hub on every Code mode start; edits here are replaced.\n' +
  '// Put your own settings in the User tab: they override the Agent Hub\n' +
  '// defaults here, except chat.disableAIFeatures.\n';

/** The enforced settings, for the window's workspace file. */
export function enforcedWorkspaceSettings(): Record<string, unknown> {
  return Object.fromEntries(ENFORCED_SETTINGS.map((s) => [s.key, s.value]));
}

export function codeServerDefaultArgv(): string[] {
  return DEFAULT_LAUNCH_FLAGS.flatMap((flag) => flag.argv);
}

export interface ManagedSettings {
  settings: Record<string, unknown>;
  /** Enforced keys whose value in the user's settings.json is being overridden. */
  overridden: string[];
}

/**
 * The machine settings for a start, given the text of the user's
 * settings.json (null when it does not exist). A file that does not parse
 * counts as setting nothing, so every default applies.
 */
export function managedMachineSettings(userSettingsText: string | null): ManagedSettings {
  let user: Record<string, unknown> = {};
  if (userSettingsText != null) {
    const errors: ParseError[] = [];
    const value: unknown = parse(userSettingsText, errors, { allowTrailingComma: true });
    if (errors.length === 0 && value && typeof value === 'object' && !Array.isArray(value)) {
      user = value as Record<string, unknown>;
    }
  }
  const has = (key: string) => Object.prototype.hasOwnProperty.call(user, key);
  const settings: Record<string, unknown> = {};
  for (const d of DEFAULT_SETTINGS) {
    if (!has(d.key)) settings[d.key] = d.value;
  }
  const overridden: string[] = [];
  for (const e of ENFORCED_SETTINGS) {
    settings[e.key] = e.value;
    if (has(e.key) && JSON.stringify(user[e.key]) !== JSON.stringify(e.value)) {
      overridden.push(e.key);
    }
  }
  return { settings, overridden };
}

export function machineSettingsText(settings: Record<string, unknown>): string {
  return `${MACHINE_SETTINGS_HEADER}${JSON.stringify(settings, null, 2)}\n`;
}

export function userSettingsPath(userDataDir: string): string {
  return path.join(userDataDir, 'User', 'settings.json');
}

export function machineSettingsPath(userDataDir: string): string {
  return path.join(userDataDir, 'Machine', 'settings.json');
}

/** Read the user's settings.json and compute this start's machine settings. */
export async function readManagedSettings(userDataDir: string): Promise<ManagedSettings> {
  let text: string | null = null;
  try {
    text = await fsp.readFile(userSettingsPath(userDataDir), 'utf8');
  } catch {
    // No user settings yet.
  }
  return managedMachineSettings(text);
}

/**
 * Keys the settings import never copies, because Agent Hub sets them: chat
 * and Copilot stay off and workspace trust stays disabled whatever the
 * source editor had.
 */
export function enforcedImportReason(key: string): string | null {
  const lower = key.toLowerCase();
  if (ENFORCED_SETTINGS.some((s) => s.key.toLowerCase() === lower)) return 'set by Agent Hub';
  if (lower.startsWith('security.workspace.trust')) return 'set by Agent Hub';
  if (lower.startsWith('github.copilot')) return 'Copilot is off in Code mode';
  return null;
}

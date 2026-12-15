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
 * Primary-sidebar visibility and panel pinning are saved layout state, not
 * settings in ah3. See test/fixtures/code-server-chrome-verification.md for
 * the unsupported defaults and the follow-up tracking them.
 *
 * Four layers apply them:
 *
 * - Application-scoped defaults are inserted into User/settings.json only
 *   when absent. Machine settings and extension configurationDefaults cannot
 *   set them in the web build. Comments and existing user values are kept.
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
 *
 * When the machine file holds a key, the editor writes a change to that key
 * there too: picking a color theme with the theme picker lands in
 * Machine/settings.json, not the user's settings.json. So a default key
 * whose value in the previous machine file differs from the Agent Hub
 * default was changed by the user in the editor, and is carried over instead
 * of being reset.
 */
import { promises as fsp } from 'fs';
import path from 'path';
import { applyEdits, modify, parse, type ParseError } from 'jsonc-parser';
import { fonts } from '../shared/designTokens.js';
import { EDITOR_THEME_ID } from './editor-theme.js';

/** Checked against the published build; see test/fixtures/code-server-ah3-verification.md. */
export const DEFAULTS_VERIFIED_ON = '4.146.0-ah3';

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

/** Application settings must be seeded in User/settings.json, never Machine. */
export const DEFAULT_APPLICATION_SETTINGS: readonly SettingDefault[] = [
  {
    key: 'window.menuBarVisibility',
    value: 'hidden',
    hides: 'the editor menu bar and its otherwise empty title area',
    why: 'Agent Hub draws the title and native menu. Toggle Editor Menu restores the full upstream menu. Application scope is ignored in Machine/settings.json on ah3.',
  },
];

/** Applied unless the user's settings.json sets the key. */
export const DEFAULT_SETTINGS: readonly SettingDefault[] = [
  {
    key: 'window.commandCenter',
    value: false,
    hides: 'the editor command center in the title area',
    why: 'Agent Hub draws the session title. Go to File and Command Palette remain available from the desktop menu and shortcuts.',
  },
  {
    key: 'workbench.layoutControl.enabled',
    value: false,
    hides: 'the editor layout buttons in the title area',
    why: 'Agent Hub owns the surrounding layout. Editor layout commands remain available in the command palette.',
  },
  {
    key: 'workbench.activityBar.location',
    value: 'hidden',
    hides: 'the editor activity bar and its Manage entry',
    why: 'The Files rail provides Search, Source Control and Extensions. Settings and other Manage commands remain in the desktop menu and command palette; restoring the activity bar restores Manage.',
  },
  {
    key: 'workbench.statusBar.visible',
    value: false,
    hides: 'the editor status bar beneath only the editor pane',
    why: 'Agent Hub draws one status bar across the whole window. The user can restore editor chrome in Settings.',
  },
  {
    key: 'workbench.experimental.modernUI',
    value: false,
    hides: 'upstream floating panels and connected tabs with a shorter tab strip',
    why: 'The ah3 build enables the experimental UI by default. Keep the 35px tab layout that the Agent Hub style patch and shared tabStrip token target. A user can still opt into the experimental layout.',
  },
  {
    key: 'workbench.startupEditor',
    value: 'none',
    hides: 'the Welcome tab and its walkthroughs on open',
    why: 'Opening Code mode should land on the session files without a Welcome tab.',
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
  {
    key: 'workbench.colorTheme',
    value: EDITOR_THEME_ID,
    hides: "the stock dark theme's colors",
    why: 'The editor wears the Agent Hub theme from the bundled extension, generated from the shared design tokens, so it matches the chat beside it. The value is the theme id from the extension manifest.',
  },
  {
    key: 'editor.fontFamily',
    value: fonts.mono,
    hides: "the editor's own monospace stack",
    why: 'Code in the editor uses the same font as code in Agent Hub chat.',
  },
  {
    key: 'terminal.integrated.fontFamily',
    value: fonts.mono,
    hides: "the terminal's fallback to the editor font",
    why: 'Same font as the editor and chat; set on its own so a user who changes only the editor font keeps the app font in the terminal.',
  },
  {
    key: 'debug.console.fontFamily',
    value: fonts.mono,
    hides: "the debug console's fallback to the editor font",
    why: 'Same as the terminal.',
  },
  {
    key: 'markdown.preview.fontFamily',
    value: fonts.sans,
    hides: "the Markdown preview's own sans stack",
    why: 'Rendered Markdown reads like Agent Hub chat and wiki pages.',
  },
  {
    key: 'remote.otherPortsAttributes',
    value: { onAutoForward: 'openBrowser' },
    hides: "the 'Your application is running on port' toast and its Open in Browser button",
    why: "A dev server started in the editor's terminal opens in the session's Browser tab by itself. The editor opens it as <origin>/proxy/<port>/, which the workbench loads on loopback (code-mode-editor-links.ts). Ports listed in remote.portsAttributes keep their own action.",
  },
];

/**
 * Settings files Agent Hub owns entirely, with a header that says so; the
 * user's own settings go in the User settings tab.
 */
export const MACHINE_SETTINGS_HEADER =
  '// Written by Agent Hub on every Code mode start; edits here are replaced,\n' +
  '// except a change to one of the defaults (a theme you pick, for example).\n' +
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
  /** Updated JSONC only when a missing application default needs inserting. */
  userSettingsText?: string | null;
}

function parseSettings(text: string | null): Record<string, unknown> {
  if (text == null) return {};
  const errors: ParseError[] = [];
  const value: unknown = parse(text, errors, { allowTrailingComma: true });
  if (errors.length === 0 && value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

const sameValue = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * The machine settings for a start, given the text of the user's
 * settings.json and of the machine settings the last start wrote (null when
 * a file does not exist). A file that does not parse counts as setting
 * nothing, so every default applies.
 */
export function managedMachineSettings(
  userSettingsText: string | null,
  previousMachineText: string | null = null,
): ManagedSettings {
  const user = parseSettings(userSettingsText);
  const previous = parseSettings(previousMachineText);
  const has = (obj: Record<string, unknown>, key: string) =>
    Object.prototype.hasOwnProperty.call(obj, key);
  const settings: Record<string, unknown> = {};
  for (const d of DEFAULT_SETTINGS) {
    if (has(user, d.key)) continue;
    settings[d.key] =
      has(previous, d.key) && !sameValue(previous[d.key], d.value) ? previous[d.key] : d.value;
  }
  const overridden: string[] = [];
  for (const e of ENFORCED_SETTINGS) {
    settings[e.key] = e.value;
    if (has(user, e.key) && !sameValue(user[e.key], e.value)) {
      overridden.push(e.key);
    }
  }
  return { settings, overridden };
}

/**
 * Seed missing application defaults without rewriting user choices or JSONC.
 * Invalid input is left untouched. A previous machine choice is migrated because
 * ah3 ignores application settings in Machine even though its UI can write there.
 */
export function managedUserSettingsText(
  userText: string | null,
  previousMachineText: string | null = null,
): string | null {
  const errors: ParseError[] = [];
  const original = userText ?? '{}\n';
  const user: unknown = parse(original, errors, { allowTrailingComma: true });
  if (errors.length || !user || typeof user !== 'object' || Array.isArray(user)) return null;
  const previous = parseSettings(previousMachineText);
  let text = original;
  for (const entry of DEFAULT_APPLICATION_SETTINGS) {
    if (Object.prototype.hasOwnProperty.call(user, entry.key)) continue;
    const value = Object.prototype.hasOwnProperty.call(previous, entry.key)
      ? previous[entry.key]
      : entry.value;
    text = applyEdits(
      text,
      modify(text, [entry.key], value, {
        formattingOptions: { insertSpaces: true, tabSize: 2, eol: '\n' },
      }),
    );
  }
  return text === original ? null : text;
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

async function readText(file: string): Promise<string | null> {
  try {
    return await fsp.readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * Read the user's settings.json and the last machine settings, and compute
 * this start's machine settings.
 */
export async function readManagedSettings(userDataDir: string): Promise<ManagedSettings> {
  const user = await readText(userSettingsPath(userDataDir));
  const machine = await readText(machineSettingsPath(userDataDir));
  return {
    ...managedMachineSettings(user, machine),
    userSettingsText: managedUserSettingsText(user, machine),
  };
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

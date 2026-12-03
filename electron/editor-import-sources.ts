/**
 * Finds Cursor and VS Code installs to import Code mode settings from.
 *
 * Only reads. The user's own editor install is never written; the import
 * writes to the Code mode profile only (see editor-import-plan.ts).
 *
 * User dirs (settings.json, keybindings.json, snippets/) per OS:
 *   macOS   ~/Library/Application Support/<App>/User
 *   Windows %APPDATA%\<App>\User
 *   Linux   $XDG_CONFIG_HOME/<App>/User, else ~/.config/<App>/User
 * Extensions live in ~/.<dir>/extensions on every OS, listed in the
 * extensions.json manifest the editor keeps there.
 */
import { promises as fsp } from 'fs';
import path from 'path';

export type EditorSourceId = 'cursor' | 'vscode' | 'vscode-insiders' | 'vscodium';

interface EditorKind {
  id: EditorSourceId;
  name: string;
  /** Folder under the OS config dir. */
  appFolder: string;
  /** Folder under the home dir that holds `extensions/`. */
  homeFolder: string;
}

export const EDITOR_KINDS: readonly EditorKind[] = [
  { id: 'cursor', name: 'Cursor', appFolder: 'Cursor', homeFolder: '.cursor' },
  { id: 'vscode', name: 'VS Code', appFolder: 'Code', homeFolder: '.vscode' },
  {
    id: 'vscode-insiders',
    name: 'VS Code Insiders',
    appFolder: 'Code - Insiders',
    homeFolder: '.vscode-insiders',
  },
  { id: 'vscodium', name: 'VSCodium', appFolder: 'VSCodium', homeFolder: '.vscode-oss' },
];

export interface EditorSourceLocation {
  id: EditorSourceId;
  name: string;
  userDir: string;
  extensionsDir: string;
}

export interface DiscoveryEnv {
  platform: NodeJS.Platform;
  home: string;
  env: NodeJS.ProcessEnv;
}

function pathFor(platform: NodeJS.Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix;
}

/** The OS config dir that holds `<App>/User`. */
export function editorConfigRoot({ platform, home, env }: DiscoveryEnv): string {
  const p = pathFor(platform);
  if (platform === 'darwin') return p.join(home, 'Library', 'Application Support');
  if (platform === 'win32') return env.APPDATA || p.join(home, 'AppData', 'Roaming');
  // The XDG spec says to ignore a relative XDG_CONFIG_HOME.
  const xdg = env.XDG_CONFIG_HOME;
  return xdg && p.isAbsolute(xdg) ? xdg : p.join(home, '.config');
}

/** Where each supported editor keeps its files on this OS, found or not. */
export function editorSourceLocations(input: DiscoveryEnv): EditorSourceLocation[] {
  const p = pathFor(input.platform);
  const root = editorConfigRoot(input);
  return EDITOR_KINDS.map((kind) => ({
    id: kind.id,
    name: kind.name,
    userDir: p.join(root, kind.appFolder, 'User'),
    extensionsDir: p.join(input.home, kind.homeFolder, 'extensions'),
  }));
}

export interface SourceExtension {
  /** `publisher.name`, lowercased. */
  id: string;
  version: string | null;
  /** Ships with the editor (Cursor's own extensions); never installed elsewhere. */
  builtIn: boolean;
}

export interface EditorSource extends EditorSourceLocation {
  settingsPath: string | null;
  keybindingsPath: string | null;
  snippetFiles: string[];
  sourceExtensions: SourceExtension[];
}

const SNIPPET_FILE = /\.(json|code-snippets)$/i;

async function fileIfExists(file: string): Promise<string | null> {
  try {
    return (await fsp.stat(file)).isFile() ? file : null;
  } catch {
    return null;
  }
}

export async function listSnippetFiles(userDir: string): Promise<string[]> {
  try {
    const entries = await fsp.readdir(path.join(userDir, 'snippets'), { withFileTypes: true });
    return entries
      .filter((e) => e.isFile() && SNIPPET_FILE.test(e.name))
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

/**
 * Cursor bundles its own extensions under the `anysphere` publisher; they
 * only work inside Cursor.
 */
function isBuiltIn(sourceId: EditorSourceId, id: string, metadata: unknown): boolean {
  if (metadata && typeof metadata === 'object' && (metadata as { isBuiltin?: unknown }).isBuiltin)
    return true;
  return sourceId === 'cursor' && id.startsWith('anysphere.');
}

/** Installed extensions from `<extensionsDir>/extensions.json`; empty when there is none. */
export async function readExtensionManifest(
  extensionsDir: string,
  sourceId: EditorSourceId | null = null,
): Promise<SourceExtension[]> {
  let raw: unknown;
  try {
    raw = JSON.parse(await fsp.readFile(path.join(extensionsDir, 'extensions.json'), 'utf8'));
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: SourceExtension[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const e = entry as { identifier?: { id?: unknown }; version?: unknown; metadata?: unknown };
    const id = typeof e.identifier?.id === 'string' ? e.identifier.id.trim().toLowerCase() : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      version: typeof e.version === 'string' ? e.version : null,
      builtIn: sourceId ? isBuiltIn(sourceId, id, e.metadata) : false,
    });
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

export async function inspectEditorSource(loc: EditorSourceLocation): Promise<EditorSource | null> {
  const [settingsPath, keybindingsPath, snippetFiles, extensions] = await Promise.all([
    fileIfExists(path.join(loc.userDir, 'settings.json')),
    fileIfExists(path.join(loc.userDir, 'keybindings.json')),
    listSnippetFiles(loc.userDir),
    readExtensionManifest(loc.extensionsDir, loc.id),
  ]);
  if (!settingsPath && !keybindingsPath && snippetFiles.length === 0 && extensions.length === 0)
    return null;
  return { ...loc, settingsPath, keybindingsPath, snippetFiles, sourceExtensions: extensions };
}

/** Installs found on disk, Cursor first. */
export async function discoverEditorSources(input: DiscoveryEnv): Promise<EditorSource[]> {
  const found = await Promise.all(editorSourceLocations(input).map(inspectEditorSource));
  return found.filter((s): s is EditorSource => s !== null);
}

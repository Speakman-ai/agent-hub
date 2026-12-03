/**
 * Import settings from Cursor or VS Code into Code mode: the flow behind the
 * import window, without Electron so it runs under plain Node in tests.
 *
 * list sources → preview (reads only) → apply the previewed plan. Nothing in
 * the Code mode profile is written before apply, and apply only takes a plan
 * the user was shown. The first Code mode window offers the import once per
 * machine; File > Import Editor Settings… runs it again at any time.
 */
import { randomBytes } from 'crypto';
import { promises as fsp } from 'fs';
import os from 'os';
import path from 'path';
import {
  applyImportFiles,
  buildImportPlan,
  extensionsToLookUp,
  type CodeModeProfile,
  type ExtensionLookup,
  type ImportChoices,
  type ImportPlan,
} from './editor-import-plan.js';
import {
  discoverEditorSources,
  readExtensionManifest,
  type EditorSource,
} from './editor-import-sources.js';
import { publishFile, type CodeServerRuntime } from './code-server-runtime.js';
import { createExtensionInstaller, resolveOpenVsx } from './code-server-extensions.js';

export interface EditorImportSourceSummary {
  id: string;
  name: string;
  userDir: string;
  hasSettings: boolean;
  hasKeybindings: boolean;
  snippets: number;
  extensionCount: number;
}

export interface EditorImportPreview {
  token: string;
  plan: Omit<ImportPlan, 'snapshot'>;
}

export type EditorImportProgress =
  | { phase: 'files' }
  | { phase: 'extension'; id: string; index: number; total: number };

export interface EditorImportResult {
  sourceName: string;
  settings: number;
  keybindings: number;
  snippets: number;
  backups: string[];
  installed: string[];
  failed: Array<{ id: string; error: string }>;
  /** Not on Open VSX, built in, or the lookup failed; listed with the reason. */
  skipped: Array<{ id: string; reason: string }>;
  /** Installed extensions start after the editor window reloads. */
  reloadNeeded: boolean;
}

export interface EditorImportDeps {
  discover(): Promise<EditorSource[]>;
  profile(): Promise<CodeModeProfile>;
  lookupExtensions(ids: string[]): Promise<Map<string, ExtensionLookup>>;
  installExtension(id: string): Promise<void>;
  /** Atomic write into the profile. */
  writeFile(file: string, content: string): Promise<void>;
  /** `<userData>/code-mode-import.json`. */
  statePath: string;
}

interface ImportState {
  offerShown?: boolean;
}

export function summarizeSource(source: EditorSource): EditorImportSourceSummary {
  return {
    id: source.id,
    name: source.name,
    userDir: source.userDir,
    hasSettings: !!source.settingsPath,
    hasKeybindings: !!source.keybindingsPath,
    snippets: source.snippetFiles.length,
    extensionCount: source.sourceExtensions.filter((e) => !e.builtIn).length,
  };
}

export function createEditorImport(deps: EditorImportDeps) {
  const previews = new Map<string, { plan: ImportPlan; source: EditorSource }>();
  let sources: EditorSource[] | null = null;
  let applying = false;

  async function readState(): Promise<ImportState> {
    try {
      const parsed: unknown = JSON.parse(await fsp.readFile(deps.statePath, 'utf8'));
      return parsed && typeof parsed === 'object' ? (parsed as ImportState) : {};
    } catch {
      return {};
    }
  }

  async function writeState(state: ImportState): Promise<void> {
    await fsp.mkdir(path.dirname(deps.statePath), { recursive: true });
    await fsp.writeFile(deps.statePath, JSON.stringify(state));
  }

  async function listSources(): Promise<EditorImportSourceSummary[]> {
    sources = await deps.discover();
    return sources.map(summarizeSource);
  }

  /** True when this machine has not been offered the import and has something to import. */
  async function shouldOffer(): Promise<boolean> {
    if ((await readState()).offerShown) return false;
    return (await listSources()).length > 0;
  }

  async function markOffered(): Promise<void> {
    await writeState({ ...(await readState()), offerShown: true });
  }

  /**
   * True exactly once per machine, when there is something to import; the
   * flag is saved before returning, so a crash or a closed window does not
   * ask again. A call made while another is checking gets false.
   */
  let claiming = false;
  async function claimOffer(): Promise<boolean> {
    if (claiming) return false;
    claiming = true;
    try {
      if (!(await shouldOffer())) return false;
      await markOffered();
      return true;
    } finally {
      claiming = false;
    }
  }

  async function preview(sourceId: string): Promise<EditorImportPreview> {
    const list = sources ?? (await deps.discover());
    const source = list.find((s) => s.id === sourceId);
    if (!source) throw new Error('That editor is no longer on this machine.');
    const profile = await deps.profile();
    const installed = new Set(
      (await readExtensionManifest(profile.extensionsDir)).map((e) => e.id),
    );
    const ids = extensionsToLookUp(source, installed);
    const lookups = ids.length > 0 ? await deps.lookupExtensions(ids) : new Map();
    const plan = await buildImportPlan({
      source,
      profile,
      installedExtensions: installed,
      lookups,
    });
    const token = randomBytes(12).toString('hex');
    previews.clear();
    previews.set(token, { plan, source });
    // The snapshot holds file contents; the page needs only the changes.
    const { snapshot: _snapshot, ...shown } = plan;
    return { token, plan: shown };
  }

  async function apply(
    token: string,
    choices: ImportChoices,
    onProgress: (progress: EditorImportProgress) => void = () => {},
  ): Promise<EditorImportResult> {
    const previewed = previews.get(token);
    if (!previewed) throw new Error('Preview the import again before applying it.');
    if (applying) throw new Error('An import is already running.');
    applying = true;
    try {
      previews.delete(token);
      const { plan, source } = previewed;
      const profile = await deps.profile();
      onProgress({ phase: 'files' });
      const files = await applyImportFiles({
        plan,
        source,
        profile,
        choices,
        writeFile: deps.writeFile,
      });
      const installed: string[] = [];
      const failed: Array<{ id: string; error: string }> = [];
      const toInstall = choices.installExtensions ? plan.extensionPlan.install : [];
      for (const [index, ext] of toInstall.entries()) {
        onProgress({ phase: 'extension', id: ext.id, index, total: toInstall.length });
        try {
          await deps.installExtension(ext.id);
          installed.push(ext.id);
        } catch (err) {
          failed.push({ id: ext.id, error: err instanceof Error ? err.message : String(err) });
        }
      }
      return {
        sourceName: plan.sourceName,
        ...files,
        installed,
        failed,
        skipped: plan.extensionPlan.skipped,
        reloadNeeded: installed.length > 0,
      };
    } finally {
      applying = false;
    }
  }

  return { listSources, shouldOffer, markOffered, claimOffer, preview, apply };
}

export type EditorImport = ReturnType<typeof createEditorImport>;

/** Choices from the import page; anything not a boolean takes the safe default. */
export function parseImportChoices(raw: unknown): ImportChoices {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return {
    overwriteSettings: r.overwriteSettings === true,
    overwriteKeybindings: r.overwriteKeybindings === true,
    overwriteSnippets: r.overwriteSnippets === true,
    installExtensions: r.installExtensions !== false,
  };
}

/** The import wired to the Code mode code-server profile and this machine's editors. */
export function createCodeModeEditorImport(opts: {
  runtime: Pick<CodeServerRuntime, 'ensureCodeServer' | 'prepareProfile'>;
  /** Electron's userData dir. */
  userDataDir: string;
  platform?: NodeJS.Platform;
  home?: string;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
}): EditorImport {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const home = opts.home ?? os.homedir();
  return createEditorImport({
    discover: () => discoverEditorSources({ platform, home, env }),
    profile: async () => {
      const files = await opts.runtime.prepareProfile();
      return { userDir: path.join(files.userDataDir, 'User'), extensionsDir: files.extensionsDir };
    },
    lookupExtensions: (ids) => resolveOpenVsx(ids, { fetch: opts.fetch }),
    installExtension: createExtensionInstaller({
      ensureCodeServer: () => opts.runtime.ensureCodeServer(),
      prepareProfile: () => opts.runtime.prepareProfile(),
      platform,
      env,
    }),
    writeFile: publishFile,
    statePath: path.join(opts.userDataDir, 'code-mode-import.json'),
  });
}

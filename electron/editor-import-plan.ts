/**
 * What importing an editor's settings into the Code mode profile would
 * change, and applying it once the user has seen that.
 *
 * Building a plan only reads. Values already in the Code mode profile win
 * unless the user chooses to overwrite a section. settings.json and
 * keybindings.json are JSON with comments and trailing commas, so they go
 * through jsonc-parser, and edits to the profile's files keep its comments.
 */
import { promises as fsp } from 'fs';
import path from 'path';
import {
  applyEdits,
  modify,
  parse,
  printParseErrorCode,
  type FormattingOptions,
  type ParseError,
} from 'jsonc-parser';
import { enforcedImportReason } from './code-server-defaults.js';
import type { EditorSource } from './editor-import-sources.js';

export interface CodeModeProfile {
  /** `<user-data-dir>/User`: settings.json, keybindings.json, snippets/. */
  userDir: string;
  extensionsDir: string;
}

export type JsoncResult = { ok: true; value: unknown } | { ok: false; error: string };

/**
 * Parse JSON with comments and trailing commas. Blank text, or only
 * comments, is `fallback`. Any other top level than the fallback's kind
 * (object or array) is an error: the edits for that file could not apply.
 */
export function parseJsonc(
  text: string,
  fallback: Record<string, unknown> | unknown[],
): JsoncResult {
  if (!text.trim()) return { ok: true, value: fallback };
  const errors: ParseError[] = [];
  const value: unknown = parse(text, errors, {
    allowTrailingComma: true,
    disallowComments: false,
  });
  if (
    value === undefined &&
    errors.every((e) => printParseErrorCode(e.error) === 'ValueExpected')
  ) {
    return { ok: true, value: fallback };
  }
  if (errors.length > 0) {
    return { ok: false, error: `syntax error at offset ${errors[0].offset}` };
  }
  const want = Array.isArray(fallback) ? 'array' : 'object';
  const got = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
  if (got !== want) return { ok: false, error: `top-level ${got} where an ${want} belongs` };
  return { ok: true, value };
}

export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const bb = b as unknown[];
    return a.length === bb.length && a.every((v, i) => deepEqual(v, bb[i]));
  }
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  const keys = Object.keys(ao);
  return (
    keys.length === Object.keys(bo).length &&
    keys.every((k) => Object.prototype.hasOwnProperty.call(bo, k) && deepEqual(ao[k], bo[k]))
  );
}

/** Settings only the desktop VS Code shell reads; the editor here runs in a web view. */
const DESKTOP_WINDOW_KEYS = new Set([
  'window.titleBarStyle',
  'window.customTitleBarVisibility',
  'window.nativeTabs',
  'window.nativeFullScreen',
  'window.restoreWindows',
  'window.restoreFullscreen',
  'window.openFoldersInNewWindow',
  'window.openFilesInNewWindow',
  'window.openWithoutArgumentsInNewWindow',
  'window.newWindowDimensions',
  'window.newWindowProfile',
  'window.zoomLevel',
  'window.zoomPerWindow',
  'window.clickThroughInactive',
  'window.dialogStyle',
  'window.doubleClickIconToClose',
  'window.enableMenuBarMnemonics',
  'window.experimentalControlOverlay',
  'window.systemColorTheme',
]);

/** Why a source setting is not imported, or null when it is. */
export function droppedSettingReason(key: string): string | null {
  const enforced = enforcedImportReason(key);
  if (enforced) return enforced;
  const first = key.split('.')[0].toLowerCase();
  if (first.startsWith('cursor')) return 'Cursor only';
  if (first === 'settingssync' || first === 'sync') return 'settings sync';
  if (/telemetry/i.test(key)) return 'telemetry';
  if (first === 'update') return 'app updates';
  if (first === 'remote') return 'remote development';
  if (DESKTOP_WINDOW_KEYS.has(key)) return 'desktop window only';
  return null;
}

/** Command prefixes that exist only in Cursor. */
const CURSOR_COMMAND = /^-?(cursor|cursorai|aichat|aipopup|composer|anysphere)\./i;

export interface Keybinding {
  key: string;
  command: string;
  when?: string;
  args?: unknown;
  [extra: string]: unknown;
}

const MODIFIERS: Array<[RegExp, 'ctrl' | 'shift' | 'alt' | 'meta']> = [
  [/^ctrl[+-]/, 'ctrl'],
  [/^shift[+-]/, 'shift'],
  [/^alt[+-]/, 'alt'],
  [/^(meta|win|cmd)[+-]/, 'meta'],
];

/**
 * One canonical spelling per shortcut, following VS Code's keybindingParser:
 * modifiers may come in any order, joined by `+` or `-`, and `cmd`, `win`
 * and `meta` are the same key. `shift+ctrl+p` and `ctrl-shift-p` both become
 * `ctrl+shift+p`; chords stay space-separated.
 */
export function canonicalKey(key: string): string {
  let input = key.toLowerCase().trim();
  const chords: string[] = [];
  while (input) {
    const mods = new Set<string>();
    for (let matched = true; matched; ) {
      matched = false;
      for (const [pattern, name] of MODIFIERS) {
        const m = pattern.exec(input);
        if (m) {
          mods.add(name);
          input = input.slice(m[0].length);
          matched = true;
        }
      }
    }
    const space = input.indexOf(' ');
    const part = space > 0 ? input.slice(0, space) : input;
    input = space > 0 ? input.slice(space).trim() : '';
    const ordered = (['ctrl', 'shift', 'alt', 'meta'] as const).filter((m) => mods.has(m));
    chords.push([...ordered, part].join('+'));
  }
  return chords.join(' ');
}

const normalizeKey = canonicalKey;

function asKeybindings(value: unknown): Keybinding[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (k): k is Keybinding =>
      !!k &&
      typeof k === 'object' &&
      typeof (k as Keybinding).key === 'string' &&
      typeof (k as Keybinding).command === 'string',
  );
}

function sameBinding(a: Keybinding, b: Keybinding): boolean {
  return (
    normalizeKey(a.key) === normalizeKey(b.key) &&
    a.command === b.command &&
    (a.when ?? '') === (b.when ?? '') &&
    deepEqual(a.args, b.args)
  );
}

/** Same keys, or one is a chord that starts with the other's keys. */
function keysOverlap(a: string, b: string): boolean {
  const x = normalizeKey(a).split(' ');
  const y = normalizeKey(b).split(' ');
  const n = Math.min(x.length, y.length);
  return x.slice(0, n).every((part, i) => part === y[i]);
}

/**
 * Bindings that could fire on the same keystroke, bound differently. `when`
 * clauses are not compared: two different conditions can both be true (an
 * unconditional binding overlaps every conditional one), so any context
 * counts as overlapping and the user decides in the preview.
 */
function clashes(a: Keybinding, b: Keybinding): boolean {
  if (a.command.startsWith('-') || b.command.startsWith('-')) return false;
  return keysOverlap(a.key, b.key) && !sameBinding(a, b);
}

export interface SettingsPlan {
  add: Array<{ key: string; value: unknown }>;
  conflicts: Array<{ key: string; current: unknown; incoming: unknown }>;
  dropped: Array<{ key: string; reason: string }>;
  unchanged: number;
  /** Set when a file could not be read; the section is skipped. */
  error: string | null;
}

/**
 * Keybindings merge as a block, never entry by entry, because VS Code
 * resolves an ordered list where the last matching entry wins. By default
 * the new source bindings go before every Code mode entry, so Code mode wins
 * any overlap. With overwrite, the whole source list goes after them in its
 * own order, so the source wins and keeps its internal precedence. Nothing
 * else is removed either way: the only entries dropped are exact copies of a
 * source binding, which the appended block brings back.
 *
 * Bindings are classified by whether they take effect, not whether they are
 * in the file: a copy that a later Code mode entry overrides is a conflict.
 */
export interface KeybindingsPlan {
  /** Bindings not in Code mode that nothing there overrides. */
  add: Keybinding[];
  /**
   * Bindings a Code mode entry may override; which wins is the overwrite
   * choice. `present`: a copy is already in the file, just overridden.
   */
  conflicts: Array<{ incoming: Keybinding; current: Keybinding[]; present: boolean }>;
  /** Every importable source binding, in source order. */
  source: Keybinding[];
  dropped: Array<{ binding: Keybinding; reason: string }>;
  unchanged: number;
  error: string | null;
}

export interface SnippetFileChange {
  name: string;
  /** Code mode's file; '' when it does not exist. */
  current: string;
  incoming: string;
  /** Snippet names by what replacing the file does to them; null when a file does not parse. */
  snippets: { added: string[]; changed: string[]; removed: string[] } | null;
}

export interface SnippetsPlan {
  add: SnippetFileChange[];
  /** Same file name with different content in the profile. */
  conflicts: SnippetFileChange[];
  unchanged: number;
  /** Files left out because one side could not be read (other than missing). */
  failed: Array<{ name: string; error: string }>;
}

/** Which snippets replacing `current` with `incoming` adds, changes and removes. */
export function diffSnippetFiles(current: string, incoming: string): SnippetFileChange['snippets'] {
  const a = parseJsonc(current, {});
  const b = parseJsonc(incoming, {});
  if (!a.ok || !b.ok || !isRecord(a.value) || !isRecord(b.value)) return null;
  const cur = a.value;
  const inc = b.value;
  return {
    added: Object.keys(inc).filter((k) => !Object.hasOwn(cur, k)),
    changed: Object.keys(inc).filter((k) => Object.hasOwn(cur, k) && !deepEqual(cur[k], inc[k])),
    removed: Object.keys(cur).filter((k) => !Object.hasOwn(inc, k)),
  };
}

export type ExtensionLookup =
  | { status: 'found'; version: string | null }
  | { status: 'not-found' }
  | { status: 'error'; error: string };

export interface ExtensionsPlan {
  install: Array<{ id: string; version: string | null }>;
  alreadyInstalled: string[];
  skipped: Array<{ id: string; reason: string }>;
}

export interface ImportPlan {
  sourceId: string;
  sourceName: string;
  settings: SettingsPlan;
  keybindings: KeybindingsPlan;
  snippets: SnippetsPlan;
  extensionPlan: ExtensionsPlan;
  /**
   * Every file Apply may write or copy from, by path, as it was read (''
   * when missing). Sections with an error and unreadable snippet files are
   * left out. Apply refuses to write when any recorded file changed since.
   */
  snapshot: Record<string, string>;
}

export class StaleImportPlanError extends Error {
  constructor(file: string) {
    super(`${path.basename(file)} changed after the preview. Preview the import again.`);
    this.name = 'StaleImportPlanError';
  }
}

async function readText(file: string | null): Promise<string> {
  if (!file) return '';
  try {
    return await fsp.readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw err;
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function planSettings(sourceText: string, targetText: string): SettingsPlan {
  const plan: SettingsPlan = { add: [], conflicts: [], dropped: [], unchanged: 0, error: null };
  const source = parseJsonc(sourceText, {});
  if (!source.ok) return { ...plan, error: `The source settings.json has a ${source.error}.` };
  const target = parseJsonc(targetText, {});
  if (!target.ok) {
    return { ...plan, error: `The Code mode settings.json has a ${target.error}. Fix it first.` };
  }
  const src = isRecord(source.value) ? source.value : {};
  const cur = isRecord(target.value) ? target.value : {};
  for (const [key, value] of Object.entries(src)) {
    const reason = droppedSettingReason(key);
    if (reason) {
      plan.dropped.push({ key, reason });
    } else if (!Object.prototype.hasOwnProperty.call(cur, key)) {
      plan.add.push({ key, value });
    } else if (deepEqual(cur[key], value)) {
      plan.unchanged++;
    } else {
      plan.conflicts.push({ key, current: cur[key], incoming: value });
    }
  }
  return plan;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

export function planKeybindings(sourceText: string, targetText: string): KeybindingsPlan {
  const plan: KeybindingsPlan = {
    add: [],
    conflicts: [],
    source: [],
    dropped: [],
    unchanged: 0,
    error: null,
  };
  const source = parseJsonc(sourceText, []);
  if (!source.ok) return { ...plan, error: `The source keybindings.json has a ${source.error}.` };
  const target = parseJsonc(targetText, []);
  if (!target.ok) {
    return {
      ...plan,
      error: `The Code mode keybindings.json has a ${target.error}. Fix it first.`,
    };
  }
  const cur = asKeybindings(target.value);
  for (const binding of asKeybindings(source.value)) {
    if (CURSOR_COMMAND.test(binding.command)) {
      plan.dropped.push({ binding, reason: 'Cursor only' });
      continue;
    }
    plan.source.push(binding);
  }
  plan.source.forEach((binding, i) => {
    const laterInSource = plan.source.slice(i + 1);
    // A binding that does not exist yet would go first, before every entry.
    let copy = -1;
    cur.forEach((c, j) => {
      if (sameBinding(c, binding)) copy = j;
    });
    // Entries after the copy that override it, except ones the source also
    // puts after it: those override it in the source editor too.
    const current = cur
      .slice(copy + 1)
      .filter((c) => clashes(c, binding) && !laterInSource.some((s) => sameBinding(s, c)));
    const present = copy >= 0;
    if (current.length > 0) plan.conflicts.push({ incoming: binding, current, present });
    else if (present) plan.unchanged++;
    else plan.add.push(binding);
  });
  return plan;
}

export async function planSnippets(
  source: EditorSource,
  profile: CodeModeProfile,
  snapshot: Record<string, string> = {},
) {
  const plan: SnippetsPlan = { add: [], conflicts: [], unchanged: 0, failed: [] };
  for (const name of source.snippetFiles) {
    const sourceFile = path.join(source.userDir, 'snippets', name);
    const targetFile = path.join(profile.userDir, 'snippets', name);
    let incoming: string;
    let current: string;
    try {
      // Only a missing file reads as ''; an unreadable one must not look
      // missing, or Apply would replace content the preview never showed.
      [incoming, current] = await Promise.all([readText(sourceFile), readText(targetFile)]);
    } catch (err) {
      plan.failed.push({ name, error: errorText(err) });
      continue;
    }
    snapshot[sourceFile] = incoming;
    snapshot[targetFile] = current;
    const change = () => ({
      name,
      current,
      incoming,
      snippets: diffSnippetFiles(current, incoming),
    });
    if (current === '') plan.add.push(change());
    else if (current === incoming) plan.unchanged++;
    else plan.conflicts.push(change());
  }
  return plan;
}

export function planExtensions(
  source: EditorSource,
  installed: ReadonlySet<string>,
  lookups: ReadonlyMap<string, ExtensionLookup>,
): ExtensionsPlan {
  const plan: ExtensionsPlan = { install: [], alreadyInstalled: [], skipped: [] };
  for (const ext of source.sourceExtensions) {
    if (ext.builtIn) {
      plan.skipped.push({ id: ext.id, reason: `built into ${source.name}` });
    } else if (installed.has(ext.id)) {
      plan.alreadyInstalled.push(ext.id);
    } else {
      const lookup = lookups.get(ext.id);
      if (lookup?.status === 'found') plan.install.push({ id: ext.id, version: lookup.version });
      else if (lookup?.status === 'error')
        plan.skipped.push({ id: ext.id, reason: `Open VSX lookup failed: ${lookup.error}` });
      else plan.skipped.push({ id: ext.id, reason: 'not on Open VSX' });
    }
  }
  return plan;
}

/** Ids that need an Open VSX lookup to build the plan. */
export function extensionsToLookUp(source: EditorSource, installed: ReadonlySet<string>): string[] {
  return source.sourceExtensions.filter((e) => !e.builtIn && !installed.has(e.id)).map((e) => e.id);
}

export function profilePaths(profile: CodeModeProfile) {
  return {
    settings: path.join(profile.userDir, 'settings.json'),
    keybindings: path.join(profile.userDir, 'keybindings.json'),
    snippets: path.join(profile.userDir, 'snippets'),
  };
}

export async function buildImportPlan(input: {
  source: EditorSource;
  profile: CodeModeProfile;
  installedExtensions: ReadonlySet<string>;
  lookups: ReadonlyMap<string, ExtensionLookup>;
}): Promise<ImportPlan> {
  const { source, profile } = input;
  const target = profilePaths(profile);
  const read = async (file: string | null) => {
    try {
      return { text: await readText(file), error: null };
    } catch (err) {
      return { text: '', error: errorText(err) };
    }
  };
  const [srcSettings, curSettings, srcKeys, curKeys] = await Promise.all([
    read(source.settingsPath),
    read(target.settings),
    read(source.keybindingsPath),
    read(target.keybindings),
  ]);
  const settings = planSettings(srcSettings.text, curSettings.text);
  const settingsReadError = srcSettings.error ?? curSettings.error;
  if (settingsReadError) settings.error = `Could not read settings.json: ${settingsReadError}`;
  const keybindings = planKeybindings(srcKeys.text, curKeys.text);
  const keysReadError = srcKeys.error ?? curKeys.error;
  if (keysReadError) keybindings.error = `Could not read keybindings.json: ${keysReadError}`;
  // Only files Apply may write are recorded: a section with an error is
  // skipped, and its unread file must not block the sections that import.
  const snapshot: Record<string, string> = {};
  if (!settings.error) snapshot[target.settings] = curSettings.text;
  if (!keybindings.error) snapshot[target.keybindings] = curKeys.text;
  return {
    sourceId: source.id,
    sourceName: source.name,
    settings,
    keybindings,
    snippets: await planSnippets(source, profile, snapshot),
    extensionPlan: planExtensions(source, input.installedExtensions, input.lookups),
    snapshot,
  };
}

/** Per section: true replaces what the profile already has with the imported value. */
export interface ImportChoices {
  overwriteSettings: boolean;
  overwriteKeybindings: boolean;
  overwriteSnippets: boolean;
  installExtensions: boolean;
}

export const DEFAULT_IMPORT_CHOICES: ImportChoices = {
  overwriteSettings: false,
  overwriteKeybindings: false,
  overwriteSnippets: false,
  installExtensions: true,
};

const FORMAT: FormattingOptions = { insertSpaces: true, tabSize: 4, eol: '\n' };

export function applySettingsEdits(
  text: string,
  plan: SettingsPlan,
  overwrite: boolean,
): { text: string; count: number } {
  const entries = [
    ...plan.add,
    ...(overwrite ? plan.conflicts.map((c) => ({ key: c.key, value: c.incoming })) : []),
  ];
  let next = text.trim() ? text : '{}\n';
  for (const { key, value } of entries) {
    next = applyEdits(next, modify(next, [key], value, { formattingOptions: FORMAT }));
  }
  return { text: next, count: entries.length };
}

/** See `KeybindingsPlan` for the merge rules. */
export function applyKeybindingEdits(
  text: string,
  plan: KeybindingsPlan,
  overwrite: boolean,
): { text: string; count: number } {
  // Bindings the file does not have yet; the default writes only these.
  const fresh = [...plan.add, ...plan.conflicts.filter((c) => !c.present).map((c) => c.incoming)];
  // Overwrite also rewrites bindings that are present but overridden.
  const count = overwrite ? plan.add.length + plan.conflicts.length : fresh.length;
  if (count === 0) return { text, count: 0 };
  let next = text.trim() ? text : '[]\n';
  const insert = (index: number, binding: Keybinding) => {
    next = applyEdits(
      next,
      modify(next, [index], binding, { formattingOptions: FORMAT, isArrayInsertion: true }),
    );
  };
  const length = () => {
    const parsed = parseJsonc(next, []);
    return parsed.ok && Array.isArray(parsed.value) ? parsed.value.length : 0;
  };
  if (!overwrite) {
    // Source order, ahead of every Code mode entry.
    plan.source.filter((b) => fresh.includes(b)).forEach((b, i) => insert(i, b));
    return { text: next, count };
  }
  const parsed = parseJsonc(next, []);
  const current = parsed.ok && Array.isArray(parsed.value) ? (parsed.value as unknown[]) : [];
  const copies = current
    .map((entry, i) => ({ entry, i }))
    .filter(({ entry }) => plan.source.some((b) => deepEqual(b, entry)))
    .map(({ i }) => i)
    .reverse();
  for (const i of copies) {
    next = applyEdits(next, modify(next, [i], undefined, { formattingOptions: FORMAT }));
  }
  for (const binding of plan.source) insert(length(), binding);
  return { text: next, count };
}

export interface ApplyFilesResult {
  settings: number;
  keybindings: number;
  snippets: number;
  backups: string[];
}

/**
 * Write the planned settings, keybindings and snippets into the profile.
 * Before the first import changes settings.json or keybindings.json, a copy
 * of the original is kept next to it.
 */
export async function applyImportFiles(input: {
  plan: ImportPlan;
  source: EditorSource;
  profile: CodeModeProfile;
  choices: ImportChoices;
  writeFile: (file: string, content: string) => Promise<void>;
}): Promise<ApplyFilesResult> {
  const { plan, source, profile, choices, writeFile } = input;
  const target = profilePaths(profile);
  const result: ApplyFilesResult = { settings: 0, keybindings: 0, snippets: 0, backups: [] };
  const snapshotOf = (file: string): string => {
    const text = plan.snapshot[file];
    if (text === undefined) throw new Error(`${path.basename(file)} was not part of the preview.`);
    return text;
  };
  // Throws when a file differs from what the preview read; a value set in
  // the editor since then would otherwise be overwritten.
  const assertUnchanged = async (file: string) => {
    if ((await readText(file)) !== snapshotOf(file)) {
      throw new StaleImportPlanError(file);
    }
  };

  // Every output is computed from the preview's snapshot, never from a fresh
  // read, so the plan and the edits always describe the same file.
  const writes: Array<{ file: string; content: string; backup: boolean }> = [];
  const edit = (file: string, run: (text: string) => { text: string; count: number }): number => {
    const before = snapshotOf(file);
    const { text, count } = run(before);
    if (count === 0 || text === before) return 0;
    writes.push({ file, content: text, backup: before.trim() !== '' });
    return count;
  };
  if (!plan.settings.error) {
    result.settings = edit(target.settings, (t) =>
      applySettingsEdits(t, plan.settings, choices.overwriteSettings),
    );
  }
  if (!plan.keybindings.error) {
    result.keybindings = edit(target.keybindings, (t) =>
      applyKeybindingEdits(t, plan.keybindings, choices.overwriteKeybindings),
    );
  }
  const snippetNames = [
    ...plan.snippets.add,
    ...(choices.overwriteSnippets ? plan.snippets.conflicts : []),
  ].map((f) => f.name);
  for (const name of snippetNames) {
    writes.push({
      file: path.join(target.snippets, name),
      content: snapshotOf(path.join(source.userDir, 'snippets', name)),
      backup: false,
    });
    result.snippets++;
  }

  // Fail before writing anything when the preview is already stale.
  for (const file of Object.keys(plan.snapshot)) await assertUnchanged(file);
  for (const w of writes) {
    await fsp.mkdir(path.dirname(w.file), { recursive: true });
    const backup = backupPath(w.file);
    if (w.backup && !(await exists(backup))) {
      await fsp.writeFile(backup, snapshotOf(w.file));
      result.backups.push(backup);
    }
    // And again right before each write: an earlier write takes time, and
    // the user may save this file meanwhile.
    await assertUnchanged(w.file);
    await writeFile(w.file, w.content);
  }
  return result;
}

/** `settings.json` → `settings.before-import.json`. */
export function backupPath(file: string): string {
  const ext = path.extname(file);
  return path.join(path.dirname(file), `${path.basename(file, ext)}.before-import${ext}`);
}

async function exists(file: string): Promise<boolean> {
  try {
    await fsp.access(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * Itemized workspace memory.
 *
 * MEMORY.md facts are stored as entries (id, text, source, created and
 * last-confirmed dates, status, history) in `.agenthub/memory-entries.json`
 * beside the file, and the file's top-level bullets are rendered from them.
 * A model never rewrites the memory: it proposes add / update / retire /
 * confirm deltas naming entries by id, and {@link applyMemoryDeltas} applies
 * them. A retired fact keeps its text and end date in the store.
 *
 * MEMORY.md stays editable by hand. Before every write the whole file is
 * parsed and reconciled with the store: bullets added by hand are imported,
 * edited text is adopted (prior text kept in history), and a bullet removed
 * by hand is retired. Headings, prose, tables and fenced blocks are kept
 * where they are; only bullet lines are re-rendered.
 */
import path from 'path';
import { createHash, randomBytes } from 'crypto';
import { existsSync, mkdirSync, readFileSync } from 'fs';
import { z } from 'zod';
import {
  collapseWhitespace,
  matchBulletsToEntries,
  parseBulletRegion,
  renderBulletRegion,
  scanLines,
  type BulletRegionItem,
  type ParsedBullet,
} from './markdown-bullets.js';
import { withFileLockSync, writeFileAtomicSync } from './file-lock.js';
import { applyCreditToEntry, type CreditStillPending } from './entry-credit.js';

export const MEMORY_FILE = 'MEMORY.md';
export const MEMORY_ENTRIES_DIR = '.agenthub';
export const MEMORY_ENTRIES_FILE = 'memory-entries.json';
export const MEMORY_INJECTIONS_FILE = 'memory-injections.json';
/** Section an added fact goes under when the model names none. */
export const MEMORY_DEFAULT_SECTION = 'Notes';
export const DEFAULT_MEMORY_MAX_RETIRE_SHARE = 0.2;
export const MAX_MEMORY_DELTAS = 50;
export const MAX_MEMORY_ENTRY_CHARS = 2000;

export type MemoryEntryStatus = 'active' | 'retired';
/**
 * `file`: found in MEMORY.md (migration or a hand edit). `reflector`: a
 * reflector proposal a person approved.
 */
export type MemoryEntrySource = 'file' | 'session' | 'wiki' | 'reflector';

export type MemoryHistoryAction =
  | 'created'
  | 'imported'
  | 'updated'
  | 'edited'
  | 'retired'
  | 'restored'
  | 'removed-by-hand';

export interface MemoryHistoryEvent {
  at: string;
  action: MemoryHistoryAction;
  /** Entry text before this event (updates, edits, retires). */
  text?: string;
  reason?: string;
  source?: MemoryEntrySource;
  sourceRef?: string | null;
}

export interface MemoryEntry {
  id: string;
  text: string;
  status: MemoryEntryStatus;
  source: MemoryEntrySource;
  /** Session id for `session` entries; null otherwise. */
  sourceRef: string | null;
  createdAt: string;
  updatedAt: string;
  lastConfirmedAt: string;
  /** End date of a retired fact. */
  retiredAt: string | null;
  retireReason: string | null;
  /** Heading the bullet sits under in MEMORY.md (null above the first heading). */
  subsection: string | null;
  /** Credited runs this entry was injected into that passed first try. */
  helpful: number;
  /** Credited runs that ended in fix_no_progress or a repeated review finding. */
  harmful: number;
  /** Sessions already counted in the counters (see the skill-lesson field). */
  creditedSessions?: string[];
  history: MemoryHistoryEvent[];
}

export type MemoryEntryCounter = 'helpful' | 'harmful';

export interface MemoryStore {
  entries: MemoryEntry[];
}

const MEMORY_ID_RE = /^mem-[0-9a-f]{8}$/;
const MANAGED_RE = /^\[(mem-[0-9a-f]{8})\]\s+(.*)$/;
const HEADING_RE = /^#{1,6}[ \t]+(.*?)[ \t#]*$/;

export function isMemoryEntryId(id: string): boolean {
  return MEMORY_ID_RE.test(id);
}

/**
 * Stored form of an entry's text. A hand-written bullet may span several
 * lines (nested bullets, wrapped prose); those continuation lines keep their
 * indentation so the file renders back the way it was written.
 */
export function normalizeMemoryText(raw: string): string {
  const lines = raw
    .split('\n')
    .map((l) => l.replace(/\s+$/, ''))
    .filter((l) => l.trim());
  if (!lines.length) return '';
  const [first, ...rest] = lines;
  return [first!.trim(), ...rest.map((l) => (/^\s/.test(l) ? l : `  ${l}`))].join('\n');
}

/**
 * The identity of an entry's text: whitespace collapsed, nothing else. Only
 * texts with the same key are ever treated as the same fact by code; any
 * other match must name the entry id.
 */
function matchKey(text: string): string {
  return collapseWhitespace(text);
}

export function sameMemoryText(a: string, b: string): boolean {
  return matchKey(a) === matchKey(b);
}

/** Clamp a configured share into (0, 1]; anything invalid uses the default. */
export function resolveMaxRetireShare(raw: unknown): number {
  const n = typeof raw === 'string' && raw.trim() ? Number(raw) : raw;
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) {
    return DEFAULT_MEMORY_MAX_RETIRE_SHARE;
  }
  return Math.min(n, 1);
}

/** Retires one reconcile may make: the share of active entries, at least one. */
export function maxRetiresAllowed(activeCount: number, share: number): number {
  if (activeCount <= 0) return 0;
  return Math.max(1, Math.floor(activeCount * resolveMaxRetireShare(share)));
}

function newMemoryId(taken: Set<string>): string {
  for (;;) {
    const id = `mem-${randomBytes(4).toString('hex')}`;
    if (!taken.has(id)) return id;
  }
}

/**
 * Id for a bullet imported from MEMORY.md. Derived from the text so a
 * read-only preview (prompt injection) and the later write agree on ids.
 */
function importedMemoryId(text: string, taken: Set<string>): string {
  const base = createHash('sha1').update(matchKey(text)).digest('hex');
  for (let i = 0; i + 8 <= base.length; i += 1) {
    const id = `mem-${base.slice(i, i + 8)}`;
    if (!taken.has(id)) return id;
  }
  return newMemoryId(taken);
}

export function memoryStorePath(workspace: string): string {
  return path.join(workspace, MEMORY_ENTRIES_DIR, MEMORY_ENTRIES_FILE);
}

export function memoryInjectionsPath(workspace: string): string {
  return path.join(workspace, MEMORY_ENTRIES_DIR, MEMORY_INJECTIONS_FILE);
}

export function readMemoryStore(storePath: string): MemoryStore {
  if (!existsSync(storePath)) return { entries: [] };
  try {
    const parsed = JSON.parse(readFileSync(storePath, 'utf-8')) as Partial<MemoryStore>;
    const entries = Array.isArray(parsed.entries)
      ? parsed.entries.filter(
          (e): e is MemoryEntry => !!e && typeof e.id === 'string' && typeof e.text === 'string',
        )
      : [];
    return {
      entries: entries.map((e) => ({
        ...e,
        status: e.status === 'retired' ? 'retired' : 'active',
        sourceRef: e.sourceRef ?? null,
        retiredAt: e.retiredAt ?? null,
        retireReason: e.retireReason ?? null,
        subsection: e.subsection ?? null,
        lastConfirmedAt: e.lastConfirmedAt || e.updatedAt || e.createdAt,
        helpful: Number.isFinite(e.helpful) ? e.helpful : 0,
        harmful: Number.isFinite(e.harmful) ? e.harmful : 0,
        history: Array.isArray(e.history) ? e.history : [],
      })),
    };
  } catch (err) {
    // Never overwrite a corrupt store with an empty one: that would drop
    // every retired fact and its history.
    throw new Error(`Unreadable memory store ${storePath}: ${(err as Error).message}`);
  }
}

export function writeMemoryStore(storePath: string, store: MemoryStore): void {
  mkdirSync(path.dirname(storePath), { recursive: true });
  writeFileAtomicSync(storePath, `${JSON.stringify(store, null, 2)}\n`);
}

interface MemoryFileParse {
  items: BulletRegionItem<ParsedBullet>[];
  bullets: ParsedBullet[];
  openFence: string | null;
}

function parseMemoryFile(raw: string): MemoryFileParse {
  const lines = scanLines(raw);
  const { items, bullets } = parseBulletRegion<ParsedBullet>(lines, 0, lines.length, {
    subheadingRe: HEADING_RE,
    parseBullet: (content, subsection) => {
      if (!content) return null;
      const managed = MANAGED_RE.exec(content);
      if (managed) return { id: managed[1]!, text: managed[2]!, subsection };
      return { id: null, text: content, subsection };
    },
    appendContinuation: (b, line) => {
      b.text = `${b.text}\n${line}`;
    },
    finish: (b) => {
      b.text = normalizeMemoryText(b.text);
    },
  });
  // A bullet copied with its id is a second fact, not the same one: only the
  // first bullet keeps the id, the copy is matched by its text.
  const seenIds = new Set<string>();
  for (const b of bullets) {
    if (!b.id) continue;
    if (seenIds.has(b.id)) b.id = null;
    else seenIds.add(b.id);
  }
  return { items, bullets, openFence: lines.openFence ?? null };
}

function cloneStore(store: MemoryStore): MemoryStore {
  return { entries: store.entries.map((e) => ({ ...e, history: [...e.history] })) };
}

/**
 * Fold the current MEMORY.md into the store. Idempotent: reconciling the
 * output of a render against its own store is a no-op. Nothing in the file
 * is dropped: a bullet with no matching entry is imported.
 */
export function reconcileMemoryEntries(
  rawMemoryMd: string,
  current: MemoryStore,
  opts: { now?: Date } = {},
): { store: MemoryStore; changed: boolean } {
  const nowIso = (opts.now ?? new Date()).toISOString();
  const store = cloneStore(current);
  const { bullets } = parseMemoryFile(rawMemoryMd);
  const matches = matchBulletsToEntries(bullets, store.entries, matchKey);
  const taken = new Set(store.entries.map((e) => e.id));
  const seen = new Set<string>();
  let changed = false;

  bullets.forEach((bullet, i) => {
    const entry = matches[i];
    if (entry && !seen.has(entry.id)) {
      seen.add(entry.id);
      if (entry.subsection !== bullet.subsection) {
        entry.subsection = bullet.subsection;
        changed = true;
      }
      if (entry.text !== bullet.text) {
        entry.history.push({ at: nowIso, action: 'edited', text: entry.text });
        entry.text = bullet.text;
        entry.updatedAt = nowIso;
        entry.lastConfirmedAt = nowIso;
        changed = true;
      }
      if (entry.status === 'retired') {
        entry.history.push({ at: nowIso, action: 'restored' });
        entry.status = 'active';
        entry.retiredAt = null;
        entry.retireReason = null;
        entry.updatedAt = nowIso;
        changed = true;
      }
      return;
    }
    if (entry) return;

    const id =
      bullet.id && !taken.has(bullet.id) ? bullet.id : importedMemoryId(bullet.text, taken);
    taken.add(id);
    seen.add(id);
    store.entries.push({
      id,
      text: bullet.text,
      status: 'active',
      source: 'file',
      sourceRef: null,
      createdAt: nowIso,
      updatedAt: nowIso,
      lastConfirmedAt: nowIso,
      retiredAt: null,
      retireReason: null,
      subsection: bullet.subsection,
      helpful: 0,
      harmful: 0,
      history: [{ at: nowIso, action: 'imported' }],
    });
    changed = true;
  });

  for (const entry of store.entries) {
    if (entry.status === 'active' && !seen.has(entry.id)) {
      entry.history.push({ at: nowIso, action: 'removed-by-hand', text: entry.text });
      entry.status = 'retired';
      entry.retiredAt = nowIso;
      entry.retireReason = 'Removed from MEMORY.md by hand';
      entry.updatedAt = nowIso;
      changed = true;
    }
  }

  return { store, changed };
}

export function renderMemoryBullet(entry: MemoryEntry): string {
  return `- [${entry.id}] ${entry.text}`;
}

/**
 * Rewrite MEMORY.md's top-level bullets from the store. Every other line
 * keeps its position; a retired entry's bullet is removed; an active entry
 * with no bullet goes under its section heading, which is appended when the
 * file lacks it. A file with nothing to change comes back unchanged.
 */
export function renderMemoryEntries(rawMemoryMd: string, store: MemoryStore): string {
  const parsed = parseMemoryFile(rawMemoryMd);
  if (!parsed.items.length && !store.entries.some((e) => e.status === 'active')) {
    return rawMemoryMd;
  }
  let body = renderBulletRegion({
    items: parsed.items,
    matches: matchBulletsToEntries(parsed.bullets, store.entries, matchKey),
    entries: store.entries,
    renderBullet: renderMemoryBullet,
    openFence: parsed.openFence,
    hasNextHeading: false,
    missingHeading: (name) => `## ${name}`,
  });
  if (rawMemoryMd && !rawMemoryMd.endsWith('\n') && body.endsWith('\n')) body = body.slice(0, -1);
  return body;
}

/** Entries as they would be after reconciling with MEMORY.md, without writing. */
export function previewMemoryEntries(
  rawMemoryMd: string,
  store: MemoryStore,
  opts: { now?: Date } = {},
): MemoryEntry[] {
  return reconcileMemoryEntries(rawMemoryMd, store, opts).store.entries;
}

/**
 * Read-modify-write of a workspace's memory under the store's file lock:
 * MEMORY.md is reconciled into the store (so hand edits are imported first),
 * `fn` mutates the store, then the file is re-rendered. MEMORY.md is written
 * before the store: if the store write is lost, the next reconcile re-imports
 * the rendered bullets by id. `fileContent` replaces MEMORY.md's content
 * before reconciling (a save from the Memory page).
 */
export function mutateMemory<T>(
  workspace: string,
  fn: (store: MemoryStore) => T,
  opts: {
    now?: Date;
    fileContent?: string;
    /** False when `fn` refused the operation; nothing is written then. */
    shouldCommit?: (result: T) => boolean;
    /** Runs under the same lock once MEMORY.md and the store are written. */
    afterCommit?: (result: T) => void;
  } = {},
): T {
  const storePath = memoryStorePath(workspace);
  const memoryPath = path.join(workspace, MEMORY_FILE);
  mkdirSync(path.dirname(storePath), { recursive: true });
  return withFileLockSync(
    storePath,
    () => {
      const onDisk = existsSync(memoryPath) ? readFileSync(memoryPath, 'utf-8') : null;
      const raw = opts.fileContent ?? onDisk ?? '';
      const before = readMemoryStore(storePath);
      const { store } = reconcileMemoryEntries(raw, before, { now: opts.now });
      const result = fn(store);
      if (opts.shouldCommit && !opts.shouldCommit(result)) return result;
      const rendered = renderMemoryEntries(raw, store);
      if (rendered !== onDisk && (onDisk !== null || rendered)) {
        writeFileAtomicSync(memoryPath, rendered);
      }
      if (JSON.stringify(store) !== JSON.stringify(before)) writeMemoryStore(storePath, store);
      opts.afterCommit?.(result);
      return result;
    },
    'memory',
  );
}

/**
 * Count `sessionId`'s outcome on each listed active entry. Retired and
 * unknown ids and entries that already counted the session are skipped.
 * Returns the ids that were bumped. Counters are not rendered, so MEMORY.md
 * only changes if a hand edit was waiting to be imported.
 */
export function bumpMemoryEntryCounters(
  workspace: string,
  ids: readonly string[],
  counter: MemoryEntryCounter,
  sessionId: string,
  stillPending: CreditStillPending,
): string[] {
  if (!workspace || !ids.length) return [];
  const wanted = new Set(ids);
  return mutateMemory(
    workspace,
    (store) =>
      store.entries
        .filter((e) => wanted.has(e.id) && applyCreditToEntry(e, counter, sessionId, stillPending))
        .map((e) => e.id),
    { shouldCommit: (bumped) => bumped.length > 0 },
  );
}

// Deltas

const EntryIdSchema = z.string().regex(MEMORY_ID_RE, 'expected an entry id like mem-1a2b3c4d');
const DeltaTextSchema = z.string().trim().min(1).max(MAX_MEMORY_ENTRY_CHARS);

export const MemoryDeltaSchema = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('add'),
    text: DeltaTextSchema,
    section: z.string().trim().min(1).max(120).optional(),
  }),
  z.object({ op: z.literal('update'), id: EntryIdSchema, text: DeltaTextSchema }),
  z.object({
    op: z.literal('retire'),
    id: EntryIdSchema,
    reason: z.string().trim().min(1).max(500),
  }),
  z.object({ op: z.literal('confirm'), id: EntryIdSchema }),
]);

export const MemoryDeltaBatchSchema = z.object({
  deltas: z.array(MemoryDeltaSchema).max(MAX_MEMORY_DELTAS),
});

export type MemoryDelta = z.infer<typeof MemoryDeltaSchema>;

export type ParseMemoryDeltasResult =
  | { ok: true; deltas: MemoryDelta[] }
  | { ok: false; error: string };

/**
 * Parse a model's reply into deltas. The reply must be a JSON object
 * `{"deltas":[...]}` (a code fence or surrounding prose is tolerated). Any
 * schema violation rejects the whole reply: nothing is applied.
 */
export function parseMemoryDeltaResponse(reply: string): ParseMemoryDeltasResult {
  const text = (reply ?? '').trim();
  if (!text) return { ok: false, error: 'empty reply' };
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end < start) {
    if (/\bNO_CHANGES_NEEDED\b/.test(text)) return { ok: true, deltas: [] };
    return { ok: false, error: 'reply has no JSON object' };
  }
  let json: unknown;
  try {
    json = JSON.parse(text.slice(start, end + 1));
  } catch (err) {
    return { ok: false, error: `invalid JSON: ${(err as Error).message}` };
  }
  const parsed = MemoryDeltaBatchSchema.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return {
      ok: false,
      error: `schema: ${issue ? `${issue.path.join('.') || '(root)'} ${issue.message}` : 'invalid'}`,
    };
  }
  return { ok: true, deltas: parsed.data.deltas };
}

function sanitizeSection(raw: string | undefined): string {
  const name = collapseWhitespace((raw ?? '').replace(/^#+\s*/, '').replace(/[\s#]+$/, ''));
  return name || MEMORY_DEFAULT_SECTION;
}

export interface MemoryDeltaRejection {
  index: number;
  delta: MemoryDelta;
  reason: string;
}

export interface ApplyMemoryDeltasResult {
  /** Set when the whole batch was refused; nothing was applied then. */
  refused: string | null;
  added: string[];
  updated: string[];
  retired: string[];
  confirmed: string[];
  rejected: MemoryDeltaRejection[];
}

export interface ApplyMemoryDeltasOptions {
  now?: Date;
  source: Exclude<MemoryEntrySource, 'file'>;
  sourceRef?: string | null;
  /** Largest share of active entries the batch may retire. */
  maxRetireShare?: number;
  /**
   * Entry texts as the model saw them (id -> text). An update, retire or
   * confirm whose target is missing from it, or whose text changed since
   * (a hand edit while the model ran), is rejected: the delta was based on
   * text that no longer exists.
   */
  seenText?: ReadonlyMap<string, string>;
}

export function memoryDeltasChanged(r: ApplyMemoryDeltasResult): boolean {
  return (
    !r.refused && r.added.length + r.updated.length + r.retired.length + r.confirmed.length > 0
  );
}

/**
 * Apply deltas to the store in order. Updates, retires and confirms must
 * name an active entry by id; an unknown or retired id rejects that delta
 * (the target is never guessed). An add whose text equals an active entry
 * (ignoring whitespace) confirms that entry instead. A batch that would
 * retire more than the allowed share of active entries is refused whole, so
 * no reply can shrink the memory beyond that bound.
 */
export function applyMemoryDeltas(
  store: MemoryStore,
  deltas: MemoryDelta[],
  opts: ApplyMemoryDeltasOptions,
): ApplyMemoryDeltasResult {
  const nowIso = (opts.now ?? new Date()).toISOString();
  const sourceRef = opts.sourceRef ?? null;
  const result: ApplyMemoryDeltasResult = {
    refused: null,
    added: [],
    updated: [],
    retired: [],
    confirmed: [],
    rejected: [],
  };

  const activeIds = new Set(store.entries.filter((e) => e.status === 'active').map((e) => e.id));
  const retireTargets = new Set(
    deltas
      .filter((d): d is Extract<MemoryDelta, { op: 'retire' }> => d.op === 'retire')
      .filter((d) => activeIds.has(d.id))
      .filter((d) => {
        if (!opts.seenText) return true;
        const entry = store.entries.find((e) => e.id === d.id);
        return opts.seenText.get(d.id) === entry?.text;
      })
      .map((d) => d.id),
  );
  const allowed = maxRetiresAllowed(
    activeIds.size,
    opts.maxRetireShare ?? DEFAULT_MEMORY_MAX_RETIRE_SHARE,
  );
  if (retireTargets.size > allowed) {
    result.refused = `batch retires ${retireTargets.size} of ${activeIds.size} active entries; at most ${allowed} allowed`;
    return result;
  }

  const byId = new Map(store.entries.map((e) => [e.id, e]));
  const taken = new Set(store.entries.map((e) => e.id));
  const bump = (list: string[], id: string) => {
    if (!list.includes(id)) list.push(id);
  };

  deltas.forEach((delta, index) => {
    const reject = (reason: string) => result.rejected.push({ index, delta, reason });
    if (delta.op === 'add') {
      const text = collapseWhitespace(delta.text);
      const same = store.entries.find((e) => e.status === 'active' && sameMemoryText(e.text, text));
      if (same) {
        same.lastConfirmedAt = nowIso;
        bump(result.confirmed, same.id);
        return;
      }
      const id = newMemoryId(taken);
      taken.add(id);
      const entry: MemoryEntry = {
        id,
        text,
        status: 'active',
        source: opts.source,
        sourceRef,
        createdAt: nowIso,
        updatedAt: nowIso,
        lastConfirmedAt: nowIso,
        retiredAt: null,
        retireReason: null,
        subsection: sanitizeSection(delta.section),
        helpful: 0,
        harmful: 0,
        history: [{ at: nowIso, action: 'created', source: opts.source, sourceRef }],
      };
      store.entries.push(entry);
      byId.set(id, entry);
      result.added.push(id);
      return;
    }

    const entry = byId.get(delta.id);
    if (!entry) return reject(`unknown entry id ${delta.id}`);
    if (entry.status !== 'active') return reject(`entry ${delta.id} is retired`);
    if (opts.seenText) {
      const seen = opts.seenText.get(entry.id);
      if (seen === undefined) return reject(`entry ${delta.id} was not shown to the model`);
      if (seen !== entry.text) return reject(`entry ${delta.id} changed since the model saw it`);
    }

    if (delta.op === 'confirm') {
      entry.lastConfirmedAt = nowIso;
      bump(result.confirmed, entry.id);
      return;
    }
    if (delta.op === 'update') {
      const text = collapseWhitespace(delta.text);
      if (sameMemoryText(entry.text, text)) {
        entry.lastConfirmedAt = nowIso;
        bump(result.confirmed, entry.id);
        return;
      }
      entry.history.push({
        at: nowIso,
        action: 'updated',
        text: entry.text,
        source: opts.source,
        sourceRef,
      });
      entry.text = text;
      entry.updatedAt = nowIso;
      entry.lastConfirmedAt = nowIso;
      bump(result.updated, entry.id);
      return;
    }
    entry.history.push({
      at: nowIso,
      action: 'retired',
      text: entry.text,
      reason: delta.reason,
      source: opts.source,
      sourceRef,
    });
    entry.status = 'retired';
    entry.retiredAt = nowIso;
    entry.retireReason = delta.reason;
    entry.updatedAt = nowIso;
    bump(result.retired, entry.id);
  });

  return result;
}

/** Active entries as the model sees them when proposing deltas. */
export function formatEntriesForPrompt(entries: MemoryEntry[]): string {
  const active = entries.filter((e) => e.status === 'active');
  if (!active.length) return '(no entries yet)';
  return active.map((e) => `- [${e.id}] (section: ${e.subsection ?? 'none'}) ${e.text}`).join('\n');
}

/**
 * Content of MEMORY.md that is not an entry bullet: paragraphs, tables,
 * numbered lists and fenced blocks, split at blank lines (outside fences)
 * and headings. Headings themselves are not blocks; each block carries the
 * heading it sits under. These are hand-written and never edited by deltas,
 * but they are facts too, so prompts show them alongside the entries.
 */
export interface MemoryProseBlock {
  text: string;
  subsection: string | null;
}

export function memoryProseBlocks(rawMemoryMd: string): MemoryProseBlock[] {
  const blocks: MemoryProseBlock[] = [];
  let lines: string[] = [];
  let subsection: string | null = null;
  const flush = () => {
    if (lines.length) blocks.push({ text: lines.join('\n'), subsection });
    lines = [];
  };
  for (const item of parseMemoryFile(rawMemoryMd).items) {
    if (item.kind === 'bullet') {
      flush();
      continue;
    }
    if (item.subheading !== null) {
      flush();
      subsection = item.subheading;
      continue;
    }
    const line = item.raw.replace(/\r$/, '');
    if (!line.trim() && !item.inFence) {
      flush();
      continue;
    }
    lines.push(line);
  }
  flush();
  return blocks;
}

/** Prose blocks for the reconcile prompt, capped at `maxChars`. */
export function formatProseForPrompt(rawMemoryMd: string, maxChars = 8000): string {
  const parts: string[] = [];
  let used = 0;
  for (const b of memoryProseBlocks(rawMemoryMd)) {
    const piece = `(section: ${b.subsection ?? 'none'})\n${b.text}`;
    if (used + piece.length > maxChars) {
      parts.push('...(remaining prose truncated)');
      break;
    }
    parts.push(piece);
    used += piece.length;
  }
  return parts.join('\n\n');
}

/** MEMORY.md as a prompt shows it: entry ids removed from bullets. */
export function stripMemoryEntryIds(rawMemoryMd: string): string {
  return rawMemoryMd.replace(/^([-*+][ \t]+)\[mem-[0-9a-f]{8}\][ \t]+/gm, '$1');
}

// Prompt injection

const STOPWORDS = new Set(
  (
    'the and for are but not you all any can had her was one our out has his how its may new now ' +
    'see two way who did get let put say she too use that this with from have they will what when ' +
    'your than then them were been into more only some such also just like make over very does ' +
    'should would could about after before there their which while where these those each other'
  ).split(' '),
);

function tokens(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.toLowerCase().matchAll(/[\p{L}\p{N}_]+/gu)) {
    const t = m[0];
    if (t.length >= 3 && !STOPWORDS.has(t)) out.add(t);
  }
  return out;
}

export interface SelectMemoryOptions {
  /** Character budget for the rendered selection (headings, bullets, prose). */
  budget: number;
  now?: Date;
  /** Non-entry MEMORY.md content, ranked by relevance alongside the entries. */
  prose?: MemoryProseBlock[];
}

export interface MemorySelection {
  entries: MemoryEntry[];
  prose: MemoryProseBlock[];
  text: string;
  totalActive: number;
  totalProse: number;
}

/** Days after which recency counts half. */
const RECENCY_HALF_LIFE_DAYS = 30;
const RELEVANCE_WEIGHT = 0.7;
/** Prose has no confirmed date; it ranks as moderately recent. */
const PROSE_RECENCY = 0.5;
/** Longest section heading a selection renders. */
const MAX_SECTION_CHARS = 100;
const CLIP_MARKER = ' ...(truncated; full text in MEMORY.md)';

/**
 * Shorten an item to at most `max` characters so an entry or prose block
 * longer than the budget can still be chosen instead of never fitting.
 */
function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  return text.slice(0, Math.max(0, max - CLIP_MARKER.length)).trimEnd() + CLIP_MARKER;
}

function sectionHeading(section: string): string {
  return `### ${clip(section, MAX_SECTION_CHARS)}`;
}

type Candidate =
  | {
      kind: 'prose';
      block: MemoryProseBlock;
      subsection: string | null;
      line: string;
      shown: string;
    }
  | { kind: 'entry'; entry: MemoryEntry; subsection: string | null; line: string; shown: string };

function renderSelection(chosen: Candidate[]): string {
  const groups = new Map<string | null, Candidate[]>();
  for (const c of chosen) {
    if (!groups.has(c.subsection)) groups.set(c.subsection, []);
    groups.get(c.subsection)!.push(c);
  }
  const parts: string[] = [];
  for (const [section, list] of groups) {
    if (section) parts.push(sectionHeading(section));
    for (const c of list) parts.push(c.shown);
  }
  return parts.join('\n');
}

/**
 * Pick memory for the prompt: active entries and prose blocks ranked by
 * lexical relevance to the turn (IDF-weighted term overlap) plus recency of
 * the last-confirmed date, greedily packed into the budget, then shown
 * grouped by section (prose first, then entries in file order). Retired
 * entries are never chosen. With no query the ranking is recency alone
 * (later entries first on ties).
 */
export function selectMemoryEntries(
  entries: MemoryEntry[],
  query: string | undefined,
  opts: SelectMemoryOptions,
): MemorySelection {
  const nowMs = (opts.now ?? new Date()).getTime();
  const active = entries.filter((e) => e.status === 'active');
  const prose = opts.prose ?? [];
  // Half the budget per item: one oversized item always fits, with room left
  // for others. Scoring uses the full text; only the rendering is clipped.
  const itemCap = Math.max(1, Math.floor(opts.budget / 2));
  const candidates: Candidate[] = [
    ...prose.map(
      (block): Candidate => ({
        kind: 'prose',
        block,
        subsection: block.subsection,
        line: block.text,
        shown: clip(block.text, itemCap),
      }),
    ),
    ...active.map(
      (entry): Candidate => ({
        kind: 'entry',
        entry,
        subsection: entry.subsection ?? null,
        line: `- ${entry.text}`,
        shown: clip(`- ${entry.text}`, itemCap),
      }),
    ),
  ];
  const queryTokens = tokens(query ?? '');
  const candTokens = candidates.map((c) => tokens(`${c.subsection ?? ''} ${c.line}`));

  const df = new Map<string, number>();
  for (const set of candTokens) {
    for (const t of set) if (queryTokens.has(t)) df.set(t, (df.get(t) ?? 0) + 1);
  }
  const relevance = candTokens.map((set) => {
    let score = 0;
    for (const t of queryTokens) {
      if (set.has(t)) score += Math.log(1 + candidates.length / df.get(t)!);
    }
    return score;
  });
  const maxRel = Math.max(0, ...relevance);

  const scored = candidates.map((c, i) => {
    let recency = PROSE_RECENCY;
    if (c.kind === 'entry') {
      const confirmedMs = Date.parse(c.entry.lastConfirmedAt);
      const ageDays = Number.isFinite(confirmedMs) ? Math.max(0, nowMs - confirmedMs) / 864e5 : 365;
      recency = 1 / (1 + ageDays / RECENCY_HALF_LIFE_DAYS);
    }
    const rel = maxRel > 0 ? relevance[i]! / maxRel : 0;
    const score = maxRel > 0 ? RELEVANCE_WEIGHT * rel + (1 - RELEVANCE_WEIGHT) * recency : recency;
    return { i, score };
  });
  scored.sort((a, b) => b.score - a.score || b.i - a.i);

  const picked = new Set<number>();
  const sections = new Set<string | null>();
  let used = 0;
  for (const { i } of scored) {
    const c = candidates[i]!;
    const headingCost =
      !sections.has(c.subsection) && c.subsection ? `${sectionHeading(c.subsection)}\n`.length : 0;
    const cost = `${c.shown}\n`.length + headingCost;
    if (used + cost > opts.budget) continue;
    used += cost;
    picked.add(i);
    sections.add(c.subsection);
  }
  const chosen = candidates.filter((_, i) => picked.has(i));
  return {
    entries: chosen.flatMap((c) => (c.kind === 'entry' ? [c.entry] : [])),
    prose: chosen.flatMap((c) => (c.kind === 'prose' ? [c.block] : [])),
    text: renderSelection(chosen),
    totalActive: active.length,
    totalProse: prose.length,
  };
}

// Injection record

interface InjectionRecord {
  ids: string[];
  firstAt: string;
  lastAt: string;
}

const MAX_INJECTION_SESSIONS = 1000;

function readInjections(file: string): Record<string, InjectionRecord> {
  if (!existsSync(file)) return {};
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf-8')) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, InjectionRecord>) : {};
  } catch {
    return {};
  }
}

/**
 * Remember which entry ids were injected into a session's prompts (the union
 * over its turns), so outcomes can later be credited to the entries used.
 * Writes only when the set grows; keeps the most recent 1000 sessions.
 */
export function recordInjectedMemoryEntries(
  workspace: string,
  sessionId: string,
  ids: string[],
  now = new Date(),
): void {
  if (!sessionId || !ids.length) return;
  const file = memoryInjectionsPath(workspace);
  mkdirSync(path.dirname(file), { recursive: true });
  withFileLockSync(
    file,
    () => {
      const all = readInjections(file);
      const nowIso = now.toISOString();
      const rec = all[sessionId] ?? { ids: [], firstAt: nowIso, lastAt: nowIso };
      const fresh = ids.filter((id) => !rec.ids.includes(id));
      if (!fresh.length && all[sessionId]) return;
      rec.ids = [...rec.ids, ...fresh];
      rec.lastAt = nowIso;
      all[sessionId] = rec;
      const keys = Object.keys(all);
      if (keys.length > MAX_INJECTION_SESSIONS) {
        keys
          .sort((a, b) => (all[a]!.lastAt < all[b]!.lastAt ? -1 : 1))
          .slice(0, keys.length - MAX_INJECTION_SESSIONS)
          .forEach((k) => delete all[k]);
      }
      writeFileAtomicSync(file, `${JSON.stringify(all, null, 2)}\n`);
    },
    'memory injections',
  );
}

/** Entry ids injected into any prompt of `sessionId`, in first-injected order. */
export function getInjectedMemoryEntryIds(workspace: string, sessionId: string): string[] {
  if (!workspace || !sessionId) return [];
  return readInjections(memoryInjectionsPath(workspace))[sessionId]?.ids ?? [];
}

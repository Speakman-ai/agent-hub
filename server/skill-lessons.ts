/**
 * Itemized skill lessons.
 *
 * Approved lessons are stored as entries (id, text, provenance, counters,
 * status, history) in a JSON file next to the skill, and the `## Learned
 * Lessons` section of SKILL.md is rendered from those entries by code. No
 * step here asks a model to rewrite the section: merges and retirements are
 * deterministic, and every text change keeps the prior text in history.
 *
 * SKILL.md stays editable by hand. Before each render the section is parsed
 * and reconciled with the store: bullets added by hand are imported, edited
 * text is adopted (prior text kept in history), and a managed bullet removed
 * by hand is retired rather than silently re-added.
 */
import path from 'path';
import { createHash, randomBytes } from 'crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';

export const SKILL_LESSONS_SECTION = 'Learned Lessons';
export const SKILL_LESSONS_DIR = '.agenthub';
export const SKILL_LESSONS_FILE = 'skill-lessons.json';
export const DEFAULT_SKILL_LESSON_DEDUP_THRESHOLD = 0.8;

export type SkillLessonStatus = 'active' | 'retired';
export type SkillLessonOrigin = 'approved' | 'migrated' | 'manual';
export type SkillLessonCounter = 'helpful' | 'harmful';

export type SkillLessonHistoryAction =
  | 'created'
  | 'imported'
  | 'merged'
  | 'edited'
  | 'retired'
  | 'restored'
  | 'removed-by-hand';

export interface SkillLessonHistoryEvent {
  at: string;
  action: SkillLessonHistoryAction;
  /** Entry text before this event (edits, merges, retires). */
  text?: string;
  improvementId?: string | null;
  sessionId?: string | null;
  actor?: string | null;
}

export interface SkillLessonEntry {
  id: string;
  text: string;
  status: SkillLessonStatus;
  origin: SkillLessonOrigin;
  createdAt: string;
  updatedAt: string;
  sessionId: string | null;
  agentId: string | null;
  improvementId: string | null;
  /**
   * Text of the `###`-or-deeper heading the lesson sat under inside the
   * lessons section (null for the top of the section). Lets a retired lesson
   * be restored into the same subsection instead of wherever the last bullet is.
   */
  subsection?: string | null;
  helpful: number;
  harmful: number;
  history: SkillLessonHistoryEvent[];
}

export interface SkillLessonStore {
  skillId: string;
  entries: SkillLessonEntry[];
}

const LESSON_ID_RE = /^lesson-[0-9a-f]{8}$/;
const BULLET_RE = /^[-*+]\s+(.*)$/;
const MANAGED_RE = /^\[(lesson-[0-9a-f]{8})\]\s+(?:(\d{4}-\d{2}-\d{2}):\s+)?(.*)$/;
const DATED_RE = /^(\d{4}-\d{2}-\d{2}):\s+(.*)$/;

export function isSkillLessonId(id: string): boolean {
  return LESSON_ID_RE.test(id);
}

/** Collapse whitespace; the form lesson text is stored and rendered in. */
export function normalizeLessonText(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim();
}

/**
 * Word and symbol runs of a lesson, exact case, each marked with whether
 * whitespace precedes it. Used only for the similarity hint shown to the
 * reviewer; it never decides that two lessons are the same.
 */
function lessonTokens(text: string): string[] {
  const s = normalizeLessonText(text);
  const re = /[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]+/gu;
  const out: string[] = [];
  for (let m = re.exec(s); m; m = re.exec(s)) {
    const spaced = m.index === 0 || /\s/.test(s[m.index - 1]!);
    out.push(spaced ? ` ${m[0]}` : m[0]);
  }
  return out;
}

/**
 * The identity of a lesson's text for every "is this the same lesson"
 * decision in this module (automatic merge, matching hand-written bullets to
 * stored lessons, imported ids): the text with whitespace collapsed, nothing
 * else. Any other difference, including case or a single punctuation mark
 * (`file?` vs `file`, `-d` vs `-D`), can change a command, so only a reviewer
 * may decide two such texts mean the same thing.
 */
function matchKey(text: string): string {
  return normalizeLessonText(text);
}

function lcsLength(a: string[], b: string[]): number {
  let prev = new Array<number>(b.length + 1).fill(0);
  for (const x of a) {
    const cur = new Array<number>(b.length + 1).fill(0);
    for (let j = 0; j < b.length; j += 1) {
      cur[j + 1] = x === b[j] ? prev[j]! + 1 : Math.max(prev[j + 1]!, cur[j]!);
    }
    prev = cur;
  }
  return prev[b.length]!;
}

/**
 * How alike two lessons look, in [0, 1]: 2 * LCS / (|a| + |b|) over
 * {@link lessonTokens}. This is only a hint for the reviewer, never a merge
 * decision: no text rule can tell "the same instruction reworded" from "a
 * different instruction with one changed operand" (`git add a b` vs
 * `git add b`), so similar lessons are suggested and a human chooses.
 */
export function lessonSimilarity(a: string, b: string): number {
  const sa = lessonTokens(a);
  const sb = lessonTokens(b);
  if (sa.length === 0 && sb.length === 0) return 1;
  return (2 * lcsLength(sa, sb)) / (sa.length + sb.length);
}

/** True when two lesson texts are identical apart from whitespace (see {@link matchKey}). */
export function sameLessonText(a: string, b: string): boolean {
  return matchKey(a) === matchKey(b);
}

/** Clamp a configured threshold into (0, 1]; anything invalid uses the default. */
export function resolveDedupThreshold(raw: unknown): number {
  const n = typeof raw === 'string' && raw.trim() ? Number(raw) : raw;
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) {
    return DEFAULT_SKILL_LESSON_DEDUP_THRESHOLD;
  }
  return Math.min(n, 1);
}

export interface LessonSuggestion {
  lessonId: string;
  text: string;
  similarity: number;
}

/**
 * Active lessons at least `threshold` similar to `text`, most similar first.
 * Shown to the reviewer of a pending suggestion as merge candidates.
 */
export function suggestSimilarLessons(
  entries: SkillLessonEntry[],
  text: string,
  threshold: number,
  limit = 3,
): LessonSuggestion[] {
  return entries
    .filter((e) => e.status === 'active')
    .map((e) => ({ lessonId: e.id, text: e.text, similarity: lessonSimilarity(e.text, text) }))
    .filter((s) => s.similarity >= threshold)
    .sort((x, y) => y.similarity - x.similarity)
    .slice(0, limit);
}

/**
 * Id for a bullet imported from SKILL.md. Derived from the text so a preview
 * (read-only listing) and the later write agree on the id, and re-running the
 * import cannot mint a second entry for the same bullet.
 */
function importedLessonId(text: string, taken: Set<string>): string {
  const base = createHash('sha1').update(matchKey(text)).digest('hex');
  for (let i = 0; i + 8 <= base.length; i += 1) {
    const id = `lesson-${base.slice(i, i + 8)}`;
    if (!taken.has(id)) return id;
  }
  return newLessonId(taken);
}

function newLessonId(taken: Set<string>): string {
  for (;;) {
    const id = `lesson-${randomBytes(4).toString('hex')}`;
    if (!taken.has(id)) return id;
  }
}

export function skillLessonsStorePath(
  skillDirOrMdPath: string,
  isFlatMarkdownSkill = false,
): string {
  if (isFlatMarkdownSkill) {
    const slug = path.basename(skillDirOrMdPath).replace(/\.md$/i, '');
    return path.join(
      path.dirname(skillDirOrMdPath),
      SKILL_LESSONS_DIR,
      `skill-lessons-${slug}.json`,
    );
  }
  return path.join(skillDirOrMdPath, SKILL_LESSONS_DIR, SKILL_LESSONS_FILE);
}

export function readSkillLessonStore(storePath: string, skillId: string): SkillLessonStore {
  if (!existsSync(storePath)) return { skillId, entries: [] };
  try {
    const parsed = JSON.parse(readFileSync(storePath, 'utf-8')) as Partial<SkillLessonStore>;
    const entries = Array.isArray(parsed.entries)
      ? parsed.entries.filter(
          (e): e is SkillLessonEntry =>
            !!e && typeof e.id === 'string' && typeof e.text === 'string',
        )
      : [];
    return {
      skillId,
      entries: entries.map((e) => ({
        ...e,
        helpful: Number.isFinite(e.helpful) ? e.helpful : 0,
        harmful: Number.isFinite(e.harmful) ? e.harmful : 0,
        history: Array.isArray(e.history) ? e.history : [],
        status: e.status === 'retired' ? 'retired' : 'active',
      })),
    };
  } catch (err) {
    // A corrupt store must not be overwritten with an empty one: the next
    // render would retire nothing but would drop every counter and history.
    throw new Error(`Unreadable skill lesson store ${storePath}: ${(err as Error).message}`);
  }
}

export function writeSkillLessonStore(storePath: string, store: SkillLessonStore): void {
  mkdirSync(path.dirname(storePath), { recursive: true });
  writeFileSync(storePath, `${JSON.stringify(store, null, 2)}\n`);
}

interface ParsedBullet {
  id: string | null;
  date: string | null;
  text: string;
  /** Subsection heading the bullet sits under (null at the top of the section). */
  subsection: string | null;
}

/**
 * The section body as an ordered list of items. Lesson bullets are the only
 * items a render rewrites; every other line (prose, subheadings, fenced
 * examples, blank lines) is kept verbatim in its original position.
 */
type SectionItem =
  | { kind: 'text'; raw: string; subsection: string | null; subheading: string | null }
  | { kind: 'bullet'; bullet: ParsedBullet };

interface LessonsSection {
  /** Offset where the section body starts (just after the heading line). */
  bodyStart: number;
  /** Offset of the next level-1/2 heading, or the end of the file. */
  bodyEnd: number;
  hasNextHeading: boolean;
  headingNeedsNewline: boolean;
  items: SectionItem[];
  bullets: ParsedBullet[];
  /** Closing delimiter when a fence opened in the section is still open at EOF. */
  openFence: string | null;
}

interface MdLine {
  /** Line without its terminator. */
  raw: string;
  /** Line without its terminator or a trailing `\r`, for matching. */
  text: string;
  start: number;
  /** Offset just past the line terminator. */
  next: number;
  /** True for fence delimiter lines and everything between them. */
  inFence: boolean;
}

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

/**
 * Split into lines and mark fenced code the way CommonMark does: a fence
 * closes only on the same character with at least the opener's length and
 * nothing but whitespace after it, so a ```` fence can hold ``` lines. This
 * is the only fence tracking in the module; both the section boundaries and
 * the body items are derived from it.
 */
function scanLines(raw: string): MdLine[] & { openFence?: string } {
  const out: MdLine[] & { openFence?: string } = [];
  let open: { char: string; len: number } | null = null;
  let pos = 0;
  while (pos < raw.length) {
    const nl = raw.indexOf('\n', pos);
    const end = nl === -1 ? raw.length : nl;
    const lineRaw = raw.slice(pos, end);
    const text = lineRaw.replace(/\r$/, '');
    const m = FENCE_RE.exec(text);
    let inFence = open !== null;
    if (open) {
      if (m && m[1]![0] === open.char && m[1]!.length >= open.len && !m[2]!.trim()) open = null;
    } else if (m && !(m[1]![0] === '`' && m[2]!.includes('`'))) {
      open = { char: m[1]![0]!, len: m[1]!.length };
      inFence = true;
    }
    out.push({ raw: lineRaw, text, start: pos, next: nl === -1 ? raw.length : nl + 1, inFence });
    pos = nl === -1 ? raw.length : nl + 1;
  }
  if (open) out.openFence = open.char.repeat(open.len);
  return out;
}

function parseBullet(content: string, subsection: string | null): ParsedBullet | null {
  if (!content) return null;
  const managed = MANAGED_RE.exec(content);
  if (managed) return { id: managed[1]!, date: managed[2] ?? null, text: managed[3]!, subsection };
  const dated = DATED_RE.exec(content);
  if (dated) return { id: null, date: dated[1]!, text: dated[2]!, subsection };
  return { id: null, date: null, text: content, subsection };
}

const SUBHEADING_RE = /^#{3,6}[ \t]+(.*?)[ \t#]*$/;

function findLessonsSection(rawSkillMd: string): LessonsSection | null {
  const lines = scanLines(rawSkillMd);
  const headingRe = new RegExp(`^##[ \\t]+${SKILL_LESSONS_SECTION}[ \\t]*$`);
  const headingIdx = lines.findIndex((l) => !l.inFence && headingRe.test(l.text));
  if (headingIdx === -1) return null;
  const heading = lines[headingIdx]!;
  let endIdx = lines.length;
  for (let i = headingIdx + 1; i < lines.length; i += 1) {
    const l = lines[i]!;
    if (!l.inFence && /^#{1,2}[ \t]/.test(l.text)) {
      endIdx = i;
      break;
    }
  }
  const bodyEnd = endIdx < lines.length ? lines[endIdx]!.start : rawSkillMd.length;

  const items: SectionItem[] = [];
  let subsection: string | null = null;
  for (const line of lines.slice(headingIdx + 1, endIdx)) {
    const prev = items[items.length - 1];
    const bulletMatch = line.inFence ? null : BULLET_RE.exec(line.text);
    const bullet = bulletMatch ? parseBullet(bulletMatch[1]!.trim(), subsection) : null;
    const sub = line.inFence ? null : SUBHEADING_RE.exec(line.text);
    if (bullet) {
      items.push({ kind: 'bullet', bullet });
    } else if (!line.inFence && prev?.kind === 'bullet' && /^\s+\S/.test(line.text)) {
      // Indented continuation of a bullet joins that bullet's text.
      prev.bullet.text = `${prev.bullet.text} ${line.text.trim()}`;
    } else {
      const subheading = sub ? normalizeLessonText(sub[1]!) : null;
      if (subheading !== null) subsection = subheading;
      items.push({ kind: 'text', raw: line.raw, subsection, subheading });
    }
  }
  const bullets: ParsedBullet[] = [];
  for (const item of items) {
    if (item.kind !== 'bullet') continue;
    item.bullet.text = normalizeLessonText(item.bullet.text);
    bullets.push(item.bullet);
  }

  return {
    bodyStart: heading.next,
    bodyEnd,
    hasNextHeading: endIdx < lines.length,
    headingNeedsNewline: heading.next === rawSkillMd.length && !rawSkillMd.endsWith('\n'),
    items,
    bullets,
    // Headings inside a fence are skipped, so a fence still open at EOF can
    // only have opened inside this section.
    openFence: endIdx === lines.length ? (lines.openFence ?? null) : null,
  };
}

/**
 * Which entry each bullet stands for: by id for managed bullets, otherwise by
 * text (first unused entry with the same normalized text). Reconcile and
 * render share this so they always agree on the mapping.
 */
function matchBullets(
  bullets: ParsedBullet[],
  entries: SkillLessonEntry[],
): Array<SkillLessonEntry | undefined> {
  const byId = new Map(entries.map((e) => [e.id, e]));
  const used = new Set<string>();
  return bullets.map((b) => {
    let entry = b.id ? byId.get(b.id) : undefined;
    if (!entry && !b.id) {
      const key = matchKey(b.text);
      entry = entries.find((e) => !used.has(e.id) && matchKey(e.text) === key);
    }
    if (entry) used.add(entry.id);
    return entry;
  });
}

function cloneStore(store: SkillLessonStore): SkillLessonStore {
  return {
    skillId: store.skillId,
    entries: store.entries.map((e) => ({ ...e, history: [...e.history] })),
  };
}

export interface ReconcileResult {
  store: SkillLessonStore;
  changed: boolean;
}

/**
 * Fold the current SKILL.md lessons section into the store. Idempotent:
 * reconciling the output of a render against its own store is a no-op.
 */
export function reconcileSkillLessons(
  rawSkillMd: string,
  current: SkillLessonStore,
  opts: { now?: Date } = {},
): ReconcileResult {
  const nowIso = (opts.now ?? new Date()).toISOString();
  const store = cloneStore(current);
  const bullets = findLessonsSection(rawSkillMd)?.bullets ?? [];
  const matches = matchBullets(bullets, store.entries);
  const taken = new Set(store.entries.map((e) => e.id));
  const seen = new Set<string>();
  let changed = false;

  bullets.forEach((bullet, i) => {
    const entry = matches[i];
    if (entry) {
      if (seen.has(entry.id)) return;
      seen.add(entry.id);
      if ((entry.subsection ?? null) !== bullet.subsection) {
        // Placement only: where the lesson currently lives, for restores.
        entry.subsection = bullet.subsection;
        changed = true;
      }
      if (entry.text !== bullet.text) {
        entry.history.push({ at: nowIso, action: 'edited', text: entry.text });
        entry.text = bullet.text;
        entry.updatedAt = nowIso;
        changed = true;
      }
      if (entry.status === 'retired') {
        entry.history.push({ at: nowIso, action: 'restored' });
        entry.status = 'active';
        entry.updatedAt = nowIso;
        changed = true;
      }
      return;
    }

    const id =
      bullet.id && !taken.has(bullet.id) ? bullet.id : importedLessonId(bullet.text, taken);
    taken.add(id);
    seen.add(id);
    const createdAt = bullet.date ? `${bullet.date}T00:00:00.000Z` : nowIso;
    store.entries.push({
      id,
      text: bullet.text,
      status: 'active',
      origin: bullet.date ? 'migrated' : 'manual',
      createdAt,
      updatedAt: createdAt,
      sessionId: null,
      agentId: null,
      improvementId: null,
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
      entry.updatedAt = nowIso;
      changed = true;
    }
  }

  return { store, changed };
}

export function renderLessonBullet(entry: SkillLessonEntry): string {
  return `- [${entry.id}] ${entry.createdAt.slice(0, 10)}: ${entry.text}`;
}

interface RenderRow {
  text: string;
  subsection: string | null;
  /** Set on a subsection heading line. */
  subheading?: string | null;
  /** Store index of the lesson on a bullet row; absent on other rows. */
  order?: number;
}

/**
 * Insert a lesson that has no bullet yet (new approval or restore) where it
 * belongs: in its recorded subsection when that heading still exists (else
 * the top of the section), next to the lesson bullets around it in store
 * order. Every candidate position is a bullet boundary or the end of a
 * region's content; fences never span a subsection heading and the caller
 * closes a fence left open at EOF, so the insert always lands outside code.
 */
function insertPendingLesson(out: RenderRow[], entry: SkillLessonEntry, order: number): void {
  const wanted = entry.subsection ?? null;
  const target = out.some((r) => r.subheading === wanted && wanted !== null) ? wanted : null;
  const row: RenderRow = { text: renderLessonBullet(entry), subsection: target, order };

  // Region bounds: from just after the subsection heading (or the section
  // start) to the next subsection heading.
  const headingAt = target === null ? -1 : out.findIndex((r) => r.subheading === target);
  let regionEnd = out.length;
  for (let i = headingAt + 1; i < out.length; i += 1) {
    if (out[i]!.subheading) {
      regionEnd = i;
      break;
    }
  }
  const bullets: number[] = [];
  for (let i = headingAt + 1; i < regionEnd; i += 1) {
    if (out[i]!.order !== undefined) bullets.push(i);
  }

  if (bullets.length) {
    const before = bullets.filter((i) => out[i]!.order! < order).pop();
    out.splice(before !== undefined ? before + 1 : bullets[0]!, 0, row);
    return;
  }
  let at = regionEnd;
  while (at > headingAt + 1 && !out[at - 1]!.text.trim()) at -= 1;
  const prev = at > 0 ? out[at - 1] : undefined;
  // Keep a blank line between prose and the first bullet, as hand-written lists have.
  const needsBlank = prev !== undefined && at > headingAt + 1 && !prev.subheading;
  const blank: RenderRow = { text: '', subsection: target };
  out.splice(at, 0, ...(needsBlank ? [blank, row] : [row]));
}

/**
 * Rewrite the lesson bullets of SKILL.md's lessons section from the store.
 * Each bullet is rendered in place (or dropped when its entry is retired);
 * every other line in the section keeps its position, so subheadings and
 * fenced examples stay attached to the lessons around them. Active entries
 * with no bullet yet (new approvals, restores) are placed by
 * {@link insertPendingLesson}. Everything outside the section is kept byte-for-byte; with no
 * section and nothing to render the file is returned unchanged.
 */
export function renderSkillLessons(rawSkillMd: string, store: SkillLessonStore): string {
  const section = findLessonsSection(rawSkillMd);
  const active = store.entries.filter((e) => e.status === 'active');

  if (!section) {
    if (!active.length) return rawSkillMd;
    // A fence left open runs to EOF; close it there (same rendering) so the
    // appended section is not swallowed into the code block.
    const openFence = scanLines(rawSkillMd).openFence;
    const trimmedEnd = rawSkillMd.replace(/\s+$/, '') + (openFence ? `\n${openFence}` : '');
    const lead = trimmedEnd ? `${trimmedEnd}\n\n` : '';
    return `${lead}## ${SKILL_LESSONS_SECTION}\n${active.map(renderLessonBullet).join('\n')}\n`;
  }

  const matches = matchBullets(section.bullets, store.entries);
  const order = new Map(store.entries.map((e, i) => [e.id, i]));
  const out: RenderRow[] = [];
  const emitted = new Set<string>();
  let bulletIdx = 0;
  let current: string | null = null;
  for (const item of section.items) {
    if (item.kind === 'text') {
      current = item.subsection;
      out.push({ text: item.raw, subsection: current, subheading: item.subheading });
      continue;
    }
    const entry = matches[bulletIdx++];
    if (entry && entry.status === 'active' && !emitted.has(entry.id)) {
      emitted.add(entry.id);
      out.push({
        text: renderLessonBullet(entry),
        subsection: current,
        order: order.get(entry.id),
      });
    }
  }

  const pending = active.filter((e) => !emitted.has(e.id));
  if (pending.length && section.openFence) {
    // The section ends in an unclosed fence; anything appended after it would
    // be code. Close it at the end (same rendering: it already ran to EOF).
    out.push({ text: section.openFence, subsection: current, subheading: null });
  }
  for (const entry of pending) insertPendingLesson(out, entry, order.get(entry.id)!);

  if (section.hasNextHeading && out.length && out[out.length - 1]!.text.trim()) {
    out.push({ text: '', subsection: current, subheading: null });
  }
  let body = out.map((row) => `${row.text}\n`).join('');
  if (section.headingNeedsNewline && body) body = `\n${body}`;
  return rawSkillMd.slice(0, section.bodyStart) + body + rawSkillMd.slice(section.bodyEnd);
}

/** Entries as they would be after reconciling with SKILL.md, without writing. */
export function previewSkillLessons(
  rawSkillMd: string,
  store: SkillLessonStore,
  opts: { now?: Date } = {},
): SkillLessonEntry[] {
  return reconcileSkillLessons(rawSkillMd, store, opts).store.entries;
}

export interface AddLessonInput {
  text: string;
  improvementId?: string | null;
  sessionId?: string | null;
  agentId?: string | null;
}

export type AddLessonOutcome =
  | { kind: 'created'; entry: SkillLessonEntry }
  | { kind: 'merged'; entry: SkillLessonEntry; similarity: number }
  | { kind: 'existing'; entry: SkillLessonEntry }
  | { kind: 'merge_target_invalid'; lessonId: string };

/**
 * Add an approved lesson. It merges into an existing active lesson in two
 * cases only, and otherwise appends:
 * - the texts are identical apart from whitespace ({@link sameLessonText}),
 *   which code can decide safely;
 * - the reviewer chose a merge target (`mergeIntoLessonId`), typically from
 *   {@link suggestSimilarLessons}.
 * Similarity alone never merges: whether a reworded lesson means the same
 * thing is the reviewer's call. A merge makes the approved wording the live
 * text and keeps the replaced text in history.
 */
export function addSkillLesson(
  store: SkillLessonStore,
  input: AddLessonInput,
  opts: { now?: Date; mergeIntoLessonId?: string | null } = {},
): AddLessonOutcome {
  const nowIso = (opts.now ?? new Date()).toISOString();
  const text = normalizeLessonText(input.text);
  const improvementId = input.improvementId ?? null;

  if (improvementId) {
    const already = store.entries.find(
      (e) =>
        e.improvementId === improvementId ||
        e.history.some((h) => h.action === 'merged' && h.improvementId === improvementId),
    );
    if (already) return { kind: 'existing', entry: already };
  }

  // Torn-approve recovery: SKILL.md got the bullet but the store write was
  // lost, so the next reconcile re-imported it without provenance. Only the
  // identical text is that same bullet.
  const torn = store.entries.find(
    (e) => e.status === 'active' && !e.improvementId && e.text === text,
  );
  if (torn && improvementId && !opts.mergeIntoLessonId) {
    torn.improvementId = improvementId;
    torn.sessionId = torn.sessionId ?? input.sessionId ?? null;
    torn.agentId = torn.agentId ?? input.agentId ?? null;
    torn.origin = 'approved';
    torn.updatedAt = nowIso;
    return { kind: 'existing', entry: torn };
  }

  let target: SkillLessonEntry | undefined;
  if (opts.mergeIntoLessonId) {
    target = store.entries.find((e) => e.id === opts.mergeIntoLessonId && e.status === 'active');
    if (!target) return { kind: 'merge_target_invalid', lessonId: opts.mergeIntoLessonId };
  } else {
    target = store.entries.find((e) => e.status === 'active' && sameLessonText(e.text, text));
  }

  if (target) {
    const similarity = lessonSimilarity(target.text, text);
    target.history.push({
      at: nowIso,
      action: 'merged',
      text: target.text,
      improvementId,
      sessionId: input.sessionId ?? null,
    });
    target.text = text;
    target.updatedAt = nowIso;
    return { kind: 'merged', entry: target, similarity };
  }

  const entry: SkillLessonEntry = {
    id: newLessonId(new Set(store.entries.map((e) => e.id))),
    text,
    status: 'active',
    origin: 'approved',
    createdAt: nowIso,
    updatedAt: nowIso,
    sessionId: input.sessionId ?? null,
    agentId: input.agentId ?? null,
    improvementId,
    helpful: 0,
    harmful: 0,
    history: [{ at: nowIso, action: 'created', improvementId, sessionId: input.sessionId ?? null }],
  };
  store.entries.push(entry);
  return { kind: 'created', entry };
}

export function setSkillLessonStatus(
  store: SkillLessonStore,
  lessonId: string,
  status: SkillLessonStatus,
  opts: { now?: Date; actor?: string | null } = {},
): SkillLessonEntry | null {
  const entry = store.entries.find((e) => e.id === lessonId);
  if (!entry) return null;
  if (entry.status === status) return entry;
  const nowIso = (opts.now ?? new Date()).toISOString();
  entry.history.push({
    at: nowIso,
    action: status === 'retired' ? 'retired' : 'restored',
    text: entry.text,
    actor: opts.actor ?? null,
  });
  entry.status = status;
  entry.updatedAt = nowIso;
  return entry;
}

export function bumpLessonCounterInStore(
  store: SkillLessonStore,
  lessonId: string,
  counter: SkillLessonCounter,
  by = 1,
): SkillLessonEntry | null {
  const entry = store.entries.find((e) => e.id === lessonId);
  if (!entry) return null;
  if (!Number.isInteger(by)) throw new Error('counter increment must be an integer');
  entry[counter] = Math.max(0, entry[counter] + by);
  return entry;
}

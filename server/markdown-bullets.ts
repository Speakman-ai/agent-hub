/**
 * Markdown bullet regions backed by a store of entries.
 *
 * Skill lessons (a `## Learned Lessons` section of SKILL.md) and workspace
 * memory (all of MEMORY.md) share one shape: top-level bullets stand for
 * stored entries, every other line is kept verbatim in place, and code
 * re-renders the bullets from the store. This module holds the parts both
 * use: the CommonMark fence scanner, the region parser, the bullet-to-entry
 * matcher, and the in-place renderer that places new entries by document
 * structure.
 */

export interface MdLine {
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
const BULLET_RE = /^[-*+]\s+(.*)$/;

/**
 * Split into lines and mark fenced code the way CommonMark does: a fence
 * closes only on the same character with at least the opener's length and
 * nothing but whitespace after it, so a ```` fence can hold ``` lines. Every
 * region boundary and body item is derived from this one scan.
 */
export function scanLines(raw: string): MdLine[] & { openFence?: string } {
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

/** Collapse whitespace. */
export function collapseWhitespace(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim();
}

export interface ParsedBullet {
  /** Entry id carried by a managed bullet; null for a hand-written one. */
  id: string | null;
  text: string;
  /** Subsection heading the bullet sits under (null at the top of the region). */
  subsection: string | null;
}

/**
 * A region body as an ordered list of items. Bullets are the only items a
 * render rewrites; every other line (prose, headings, fenced examples, blank
 * lines) is kept verbatim in its original position.
 */
export type BulletRegionItem<B extends ParsedBullet> =
  | {
      kind: 'text';
      raw: string;
      subsection: string | null;
      subheading: string | null;
      inFence: boolean;
    }
  | { kind: 'bullet'; bullet: B };

export interface BulletRegionParseOptions<B extends ParsedBullet> {
  /** Headings that open a subsection; group 1 is the heading text. */
  subheadingRe: RegExp;
  /** Parse a top-level bullet's content (text after the marker, trimmed). */
  parseBullet(content: string, subsection: string | null): B | null;
  /** Fold an indented continuation line (raw, `\r` stripped) into the bullet. */
  appendContinuation(bullet: B, line: string): void;
  /** Normalize a bullet once all its continuation lines are in. */
  finish(bullet: B): void;
}

export function parseBulletRegion<B extends ParsedBullet>(
  lines: MdLine[],
  from: number,
  to: number,
  opts: BulletRegionParseOptions<B>,
): { items: BulletRegionItem<B>[]; bullets: B[] } {
  const items: BulletRegionItem<B>[] = [];
  let subsection: string | null = null;
  for (const line of lines.slice(from, to)) {
    const prev = items[items.length - 1];
    const bulletMatch = line.inFence ? null : BULLET_RE.exec(line.text);
    const bullet = bulletMatch ? opts.parseBullet(bulletMatch[1]!.trim(), subsection) : null;
    const sub = line.inFence ? null : opts.subheadingRe.exec(line.text);
    if (bullet) {
      items.push({ kind: 'bullet', bullet });
    } else if (!line.inFence && prev?.kind === 'bullet' && /^\s+\S/.test(line.text)) {
      opts.appendContinuation(prev.bullet, line.text);
    } else {
      const subheading = sub ? collapseWhitespace(sub[1]!) : null;
      if (subheading !== null) subsection = subheading;
      items.push({ kind: 'text', raw: line.raw, subsection, subheading, inFence: line.inFence });
    }
  }
  const bullets: B[] = [];
  for (const item of items) {
    if (item.kind !== 'bullet') continue;
    opts.finish(item.bullet);
    bullets.push(item.bullet);
  }
  return { items, bullets };
}

/**
 * Which entry each bullet stands for. Managed bullets claim their entries by
 * id first; then each hand-written bullet takes the first entry with the same
 * key that no bullet has claimed, so an untagged copy can never take an
 * entry a later bullet names by id. Reconcile and render share this so they
 * always agree on the mapping.
 */
export function matchBulletsToEntries<E extends { id: string; text: string }>(
  bullets: ParsedBullet[],
  entries: E[],
  keyOf: (text: string) => string,
): Array<E | undefined> {
  const byId = new Map(entries.map((e) => [e.id, e]));
  const used = new Set<string>();
  const out: Array<E | undefined> = bullets.map((b) => {
    const entry = b.id ? byId.get(b.id) : undefined;
    if (entry) used.add(entry.id);
    return entry;
  });
  bullets.forEach((b, i) => {
    if (b.id) return;
    const key = keyOf(b.text);
    const entry = entries.find((e) => !used.has(e.id) && keyOf(e.text) === key);
    if (entry) {
      used.add(entry.id);
      out[i] = entry;
    }
  });
  return out;
}

export interface RenderableEntry {
  id: string;
  status: 'active' | 'retired';
  subsection?: string | null;
}

interface RenderRow {
  text: string;
  subsection: string | null;
  /** Set on a subsection heading line. */
  subheading?: string | null;
  /** Store index of the entry on a bullet row; absent on other rows. */
  order?: number;
}

/**
 * Insert an entry that has no bullet yet (new or restored) where it belongs:
 * in its recorded subsection when that heading exists (else the top of the
 * region, or a heading created for it when `missingHeading` is given), next
 * to the bullets around it in store order. Every candidate position is a
 * bullet boundary or the end of a subsection's content; fences never span a
 * heading and the caller closes a fence left open at EOF, so the insert
 * always lands outside code.
 */
function insertPendingEntry(
  out: RenderRow[],
  wanted: string | null,
  text: string,
  order: number,
  missingHeading?: (name: string) => string,
): void {
  let target = out.some((r) => r.subheading === wanted && wanted !== null) ? wanted : null;
  if (target === null && wanted !== null && missingHeading) {
    while (out.length && !out[out.length - 1]!.text.trim()) out.pop();
    if (out.length) out.push({ text: '', subsection: null });
    out.push({ text: missingHeading(wanted), subsection: wanted, subheading: wanted });
    target = wanted;
  }
  const row: RenderRow = { text, subsection: target, order };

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

export interface RenderBulletRegionArgs<B extends ParsedBullet, E extends RenderableEntry> {
  items: BulletRegionItem<B>[];
  /** Output of {@link matchBulletsToEntries} for the region's bullets. */
  matches: Array<E | undefined>;
  entries: E[];
  renderBullet(entry: E): string;
  /** Closing delimiter when a fence opened in the region is still open at EOF. */
  openFence: string | null;
  /** True when another heading follows the region (keep a blank line before it). */
  hasNextHeading: boolean;
  /**
   * Heading line for a subsection a pending entry names but the region lacks.
   * Without it such an entry goes to the top of the region.
   */
  missingHeading?: (name: string) => string;
}

/**
 * Rewrite a region's bullets from the store. Each bullet is rendered in
 * place (or dropped when its entry is retired); every other line keeps its
 * position. Active entries with no bullet yet are placed by
 * {@link insertPendingEntry}. Returns the new region body.
 */
export function renderBulletRegion<B extends ParsedBullet, E extends RenderableEntry>(
  args: RenderBulletRegionArgs<B, E>,
): string {
  const { items, matches, entries, renderBullet } = args;
  const order = new Map(entries.map((e, i) => [e.id, i]));
  const out: RenderRow[] = [];
  const emitted = new Set<string>();
  let bulletIdx = 0;
  let current: string | null = null;
  for (const item of items) {
    if (item.kind === 'text') {
      current = item.subsection;
      out.push({ text: item.raw, subsection: current, subheading: item.subheading });
      continue;
    }
    const entry = matches[bulletIdx++];
    if (entry && entry.status === 'active' && !emitted.has(entry.id)) {
      emitted.add(entry.id);
      out.push({ text: renderBullet(entry), subsection: current, order: order.get(entry.id) });
    }
  }

  const pending = entries.filter((e) => e.status === 'active' && !emitted.has(e.id));
  if (pending.length && args.openFence) {
    // The region ends in an unclosed fence; anything appended after it would
    // be code. Close it at the end (same rendering: it already ran to EOF).
    out.push({ text: args.openFence, subsection: current, subheading: null });
  }
  for (const entry of pending) {
    insertPendingEntry(
      out,
      entry.subsection ?? null,
      renderBullet(entry),
      order.get(entry.id)!,
      args.missingHeading,
    );
  }

  if (args.hasNextHeading && out.length && out[out.length - 1]!.text.trim()) {
    out.push({ text: '', subsection: current, subheading: null });
  }
  return out.map((row) => `${row.text}\n`).join('');
}

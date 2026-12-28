/**
 * Merge a registry file (one most branches add an entry to) by keeping both
 * sides' additions.
 *
 * Two branches that each append an entry conflict in git although nothing is
 * in dispute. Files a repo opts in (`merge: additive` in
 * `.agent-hub/base-drift.yaml`) are merged here instead: every conflict must be
 * two insertions at one spot, and the result must parse to exactly the entries
 * of both sides, none twice. Anything else is refused, and the conflict goes
 * to the session as any other does.
 */
import { execFile } from 'child_process';
import { mkdtemp, rm, writeFile } from 'fs/promises';
import os from 'os';
import path from 'path';
import { isDeepStrictEqual, promisify } from 'util';
import { parse as parseYaml } from 'yaml';
import { FEATURE_MAP_RELATIVE_PATH, parseFeatureMap } from '../feature-map.js';

const execFileAsync = promisify(execFile);

export type AdditiveMergeResult = { ok: true; text: string } | { ok: false; reason: string };

/** Formats whose result can be checked, so the only ones that may opt in. */
export function canMergeAdditively(filePath: string): boolean {
  return /\.(ya?ml|json)$/i.test(filePath);
}

/** Long enough that no file content reads as a marker. */
const MARKER_SIZE = 61;
const marker = (char: string): RegExp => new RegExp(`^\\${char}{${MARKER_SIZE}}(\\s|$)`);
const OURS = marker('<');
const BASE = marker('|');
const THEIRS = marker('=');
const END = marker('>');

/** Three-way merge of one registry file. `ours` additions come first. */
export async function mergeAdditive(args: {
  path: string;
  base: string;
  ours: string;
  theirs: string;
}): Promise<AdditiveMergeResult> {
  if (!canMergeAdditively(args.path)) return { ok: false, reason: 'not a YAML or JSON file' };
  const merged = await mergeWithBase(args);
  if (merged === null) return { ok: false, reason: 'git could not merge the file' };
  const text = keepBothSides(merged);
  if (text === null) return { ok: false, reason: 'the conflict is more than added entries' };
  try {
    const [base, ours, theirs, result] = [args.base, args.ours, args.theirs, text].map((t) =>
      parseRegistry(args.path, t),
    );
    if (!isUnion(base, ours, theirs, result)) {
      return {
        ok: false,
        reason: 'the merged file does not hold exactly the entries of both sides',
      };
    }
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
  return { ok: true, text };
}

/** `git merge-file` output with the base shown in each conflict; null when git fails. */
async function mergeWithBase(sides: {
  base: string;
  ours: string;
  theirs: string;
}): Promise<string | null> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'additive-merge-'));
  try {
    await Promise.all(
      (['ours', 'base', 'theirs'] as const).map((side) =>
        writeFile(path.join(dir, side), sides[side]),
      ),
    );
    const args = ['merge-file', '-p', '-q', '--diff3', `--marker-size=${MARKER_SIZE}`];
    const { stdout } = await execFileAsync('git', [...args, 'ours', 'base', 'theirs'], {
      cwd: dir,
      timeout: 30_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    return stdout;
  } catch (err) {
    // The exit code is the number of conflicts, at most 127; errors are above.
    const { code, stdout } = err as { code?: unknown; stdout?: unknown };
    return typeof code === 'number' && code >= 1 && code <= 127 && typeof stdout === 'string'
      ? stdout
      : null;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** The text with every conflict replaced by both insertions; null when one is not that. */
function keepBothSides(merged: string): string | null {
  const out: string[] = [];
  let hunk: { ours: string[]; base: string[]; theirs: string[] } | null = null;
  let side: 'ours' | 'base' | 'theirs' = 'ours';
  for (const line of merged.split('\n')) {
    if (!hunk) {
      if (OURS.test(line)) {
        hunk = { ours: [], base: [], theirs: [] };
        side = 'ours';
      } else out.push(line);
    } else if (BASE.test(line)) side = 'base';
    else if (THEIRS.test(line)) side = 'theirs';
    else if (END.test(line)) {
      const both = bothInsertions(hunk.ours, hunk.base, hunk.theirs);
      if (!both) return null;
      out.push(...both);
      hunk = null;
    } else hunk[side].push(line);
  }
  return hunk ? null : out.join('\n');
}

/**
 * Both sides' new lines around the untouched base lines. git may report an
 * insertion together with a neighbouring line, so the base lines can sit
 * before or after either side's own.
 */
function bothInsertions(ours: string[], base: string[], theirs: string[]): string[] | null {
  const added = (side: string[]): { after?: string[]; before?: string[] } => {
    const extra = side.length - base.length;
    if (extra < 0) return {};
    const starts = base.every((line, i) => side[i] === line);
    const ends = base.every((line, i) => side[extra + i] === line);
    return {
      ...(starts ? { after: side.slice(base.length) } : {}),
      ...(ends ? { before: side.slice(0, extra) } : {}),
    };
  };
  const a = added(ours);
  const b = added(theirs);
  if (a.after && b.after) return [...base, ...a.after, ...b.after];
  if (a.before && b.before) return [...a.before, ...b.before, ...base];
  if (a.before && b.after) return [...a.before, ...base, ...b.after];
  if (a.after && b.before) return [...b.before, ...base, ...a.after];
  return null;
}

/** Parsed content. Throws on a syntax error, a repeated key, or an invalid feature map. */
function parseRegistry(filePath: string, text: string): unknown {
  if (filePath === FEATURE_MAP_RELATIVE_PATH) {
    const parsed = parseFeatureMap(text);
    if (!parsed.ok) throw new Error(parsed.error.message);
  }
  // JSON.parse keeps the last of two equal keys without a word, and YAML takes
  // commas JSON does not, so JSON has to pass both.
  if (/\.json$/i.test(filePath)) JSON.parse(text);
  return parseYaml(text, { maxAliasCount: 100 }) as unknown;
}

type Entry = Record<string, unknown>;

function isRecord(value: unknown): value is Entry {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Is `merged` what `base` becomes with the changes of both sides, none lost or doubled? */
function isUnion(base: unknown, ours: unknown, theirs: unknown, merged: unknown): boolean {
  if (isDeepStrictEqual(ours, base)) return isDeepStrictEqual(merged, theirs);
  if (isDeepStrictEqual(theirs, base) || isDeepStrictEqual(ours, theirs)) {
    return isDeepStrictEqual(merged, ours);
  }
  const all = [base, ours, theirs, merged];
  if (all.every(isRecord)) {
    const keys = new Set(all.flatMap((side) => Object.keys(side)));
    const [b, o, t, m] = all;
    return [...keys].every((key) => isUnion(b[key], o[key], t[key], m[key]));
  }
  if (!all.every((side): side is unknown[] => Array.isArray(side))) return false;
  if (all.flat().every((entry) => isRecord(entry) && entry.id !== undefined)) {
    const byId = all.map((side) => new Map(side.map((entry) => [(entry as Entry).id, entry])));
    if (byId.some((entries, i) => entries.size !== all[i].length)) return false;
    const ids = new Set(byId.flatMap((entries) => [...entries.keys()]));
    const [b, o, t, m] = byId;
    return [...ids].every((id) => isUnion(b.get(id), o.get(id), t.get(id), m.get(id)));
  }
  const [b, o, t, m] = all.map(countEntries);
  return [...new Set([b, o, t, m].flatMap((counts) => [...counts.keys()]))].every((entry) => {
    const had = b.get(entry) ?? 0;
    const byOurs = (o.get(entry) ?? 0) - had;
    const byTheirs = (t.get(entry) ?? 0) - had;
    const bothAdded = byOurs > 0 && byTheirs > 0;
    return !bothAdded && (m.get(entry) ?? 0) === had + byOurs + byTheirs;
  });
}

function countEntries(list: unknown[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const entry of list) {
    const key = JSON.stringify(entry);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

/**
 * Per-project feature map: `.agent-hub/features.yaml`.
 *
 * Each entry names a feature the way a user would, says how a user reaches it
 * (route + steps) and what proves it works, and optionally lists the repo path
 * globs it owns. Agents look entries up by name through the `features` ReAct
 * action instead of carrying the whole map in the prompt; QA seeds cases from
 * it; later tooling maps changed files to features through `paths`.
 *
 *   version: 1
 *   features:
 *     - id: kanban-board
 *       name: Kanban board
 *       aliases: [board, cards]
 *       route: /projects/agent-hub/board
 *       requiresSignIn: true
 *       steps:
 *         - Click New card, type a title, press Enter
 *       proof:
 *         - The card appears at the top of To Do without a reload
 *       paths: [client/src/components/kanban/**]
 *
 * `requiresSignIn` is optional. True says the server answers the route of a deployed app
 * only after signing in, so Agent Hub's check of the live site reports it when it answers
 * without. A route without the field is unknown, and nothing is reported about it.
 *
 * `signUp: true` is optional too, and marks the one feature whose route is the sign-up page
 * of a deployed app. A visit that reaches it counts as a sign-up on the Sources page.
 *
 * Parsing never throws: a malformed file comes back as an error naming the
 * line and key path, so a bad edit cannot crash a session or a request.
 */
import { promises as fs } from 'fs';
import path from 'path';
import { LineCounter, parseDocument, isNode } from 'yaml';
import { z } from 'zod';
import {
  FEATURE_MAP_RELATIVE_PATH,
  type FeatureEntry,
  type FeatureMapError,
} from '../shared/utils/featureMap.js';

export { FEATURE_MAP_RELATIVE_PATH };
export type { FeatureEntry, FeatureMapError };

/** Cap on file size; a feature map is prose, not data. */
export const FEATURE_MAP_MAX_BYTES = 512 * 1024;

const FEATURE_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Ids that collide with fixed REST paths under `/features/`. */
const RESERVED_FEATURE_IDS = new Set(['list']);

const nonEmpty = z.string().trim().min(1, 'must be a non-empty string');

const FeatureEntrySchema = z.strictObject({
  id: z
    .string()
    .regex(FEATURE_ID_RE, 'id must be kebab-case (a-z, 0-9, single dashes)')
    .refine((id) => !RESERVED_FEATURE_IDS.has(id), {
      message: 'id "list" is reserved (GET /features/list is the listing route)',
    }),
  name: nonEmpty,
  aliases: z.array(nonEmpty).optional(),
  description: z.string().optional(),
  route: z.string().trim().regex(/^\//, 'route must be a path starting with "/"').optional(),
  requiresSignIn: z.boolean().optional(),
  signUp: z.boolean().optional(),
  steps: z.array(nonEmpty).min(1, 'steps needs at least one step'),
  proof: z.array(nonEmpty).min(1, 'proof needs at least one observable outcome'),
  paths: z.array(nonEmpty).optional(),
});

const FeatureMapSchema = z.strictObject({
  version: z.literal(1, { error: 'version must be 1' }),
  features: z.array(FeatureEntrySchema),
});

export interface FeatureMap {
  version: 1;
  features: FeatureEntry[];
}

export type FeatureMapParseResult =
  | { ok: true; map: FeatureMap }
  | { ok: false; error: FeatureMapError };

function toEntry(raw: z.infer<typeof FeatureEntrySchema>): FeatureEntry {
  return {
    id: raw.id,
    name: raw.name,
    aliases: raw.aliases ?? [],
    description: raw.description?.trim() || null,
    route: raw.route ?? null,
    ...(raw.requiresSignIn !== undefined && { requiresSignIn: raw.requiresSignIn }),
    ...(raw.signUp !== undefined && { signUp: raw.signUp }),
    steps: raw.steps,
    proof: raw.proof,
    paths: raw.paths ?? [],
  };
}

export function parseFeatureMap(yamlText: string): FeatureMapParseResult {
  if (Buffer.byteLength(yamlText, 'utf8') > FEATURE_MAP_MAX_BYTES) {
    return {
      ok: false,
      error: {
        message: `feature map exceeds ${FEATURE_MAP_MAX_BYTES} bytes`,
        line: null,
        path: null,
      },
    };
  }
  const lineCounter = new LineCounter();
  const doc = parseDocument(yamlText, { lineCounter, prettyErrors: false });
  if (doc.errors.length > 0) {
    const first = doc.errors[0];
    const line = first.linePos?.[0]?.line ?? lineCounter.linePos(first.pos[0]).line;
    return {
      ok: false,
      error: { message: first.message.split('\n')[0], line, path: null },
    };
  }
  // toJS() resolves aliases and throws on an unresolved one or on runaway
  // expansion (yaml's maxAliasCount), neither of which shows up in doc.errors.
  let data: unknown;
  try {
    data = doc.toJS({ maxAliasCount: 100 });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: { message: message.split('\n')[0], line: null, path: null } };
  }
  const result = FeatureMapSchema.safeParse(data);
  if (!result.success) {
    const issue = result.error.issues[0];
    const keyPath = issue.path.filter(
      (p): p is string | number => typeof p === 'string' || typeof p === 'number',
    );
    return {
      ok: false,
      error: {
        message: issue.message,
        line: lineForPath(doc, lineCounter, keyPath),
        path: keyPath.length ? keyPath.join('.') : null,
      },
    };
  }

  const seen = new Map<string, number>();
  for (let i = 0; i < result.data.features.length; i++) {
    const id = result.data.features[i].id;
    if (seen.has(id)) {
      const keyPath = ['features', i, 'id'];
      return {
        ok: false,
        error: {
          message: `duplicate feature id "${id}" (first used by features.${seen.get(id)})`,
          line: lineForPath(doc, lineCounter, keyPath),
          path: keyPath.join('.'),
        },
      };
    }
    seen.set(id, i);
  }

  const signUps = result.data.features.flatMap((f, i) => (f.signUp ? [i] : []));
  const wrongSignUp =
    signUps.length > 1
      ? { i: signUps[1]!, message: 'only one feature can be the sign-up page' }
      : signUps.length === 1 && !result.data.features[signUps[0]!]!.route
        ? { i: signUps[0]!, message: 'the sign-up page needs a route' }
        : null;
  if (wrongSignUp) {
    const keyPath = ['features', wrongSignUp.i, 'signUp'];
    return {
      ok: false,
      error: {
        message: wrongSignUp.message,
        line: lineForPath(doc, lineCounter, keyPath),
        path: keyPath.join('.'),
      },
    };
  }

  return { ok: true, map: { version: 1, features: result.data.features.map(toEntry) } };
}

/** Line of the deepest node that exists along `keyPath` (a missing key points at its parent). */
function lineForPath(
  doc: ReturnType<typeof parseDocument>,
  lineCounter: LineCounter,
  keyPath: Array<string | number>,
): number | null {
  for (let len = keyPath.length; len >= 0; len--) {
    const node = len === 0 ? doc.contents : doc.getIn(keyPath.slice(0, len), true);
    if (isNode(node) && node.range) return lineCounter.linePos(node.range[0]).line;
  }
  return null;
}

export type FeatureMapLoadResult =
  | { exists: false; content: null; map: null; error: null }
  | { exists: true; content: string; map: FeatureMap | null; error: FeatureMapError | null };

export function featureMapPath(root: string): string {
  return path.join(root, FEATURE_MAP_RELATIVE_PATH);
}

/** Read and parse the map under `root`. A missing file is not an error; an unreadable one is. */
export async function loadFeatureMap(root: string): Promise<FeatureMapLoadResult> {
  let content: string;
  try {
    content = await fs.readFile(featureMapPath(root), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { exists: false, content: null, map: null, error: null };
    }
    const message = err instanceof Error ? err.message : String(err);
    return { exists: true, content: '', map: null, error: { message, line: null, path: null } };
  }
  const parsed = parseFeatureMap(content);
  return parsed.ok
    ? { exists: true, content, map: parsed.map, error: null }
    : { exists: true, content, map: null, error: parsed.error };
}

/** Validate then write. Returns the parse error instead of writing a bad file. */
export async function saveFeatureMap(
  root: string,
  content: string,
): Promise<FeatureMapParseResult> {
  const parsed = parseFeatureMap(content);
  if (!parsed.ok) return parsed;
  const file = featureMapPath(root);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content.endsWith('\n') ? content : `${content}\n`, 'utf8');
  return parsed;
}

// ── Lookup ────────────────────────────────────────────────────────────────

function normalize(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function tokens(s: string): string[] {
  return normalize(s)
    .split(' ')
    .filter((t) => t.length > 0);
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

function tokenMatches(q: string, c: string): boolean {
  if (q === c) return true;
  if (q.length >= 3 && c.startsWith(q)) return true;
  if (c.length >= 3 && q.startsWith(c)) return true;
  return q.length >= 5 && levenshtein(q, c) <= 1;
}

/** Similarity of the query to one label (name, id or alias), 0..100. */
function scoreLabel(query: string, label: string): number {
  const q = normalize(query);
  const c = normalize(label);
  if (!q || !c) return 0;
  if (q === c) return 100;
  const qt = tokens(q);
  const ct = tokens(c);
  const hit = qt.filter((t) => ct.some((u) => tokenMatches(t, u))).length;
  const overlap = hit / Math.max(qt.length, 1);
  const coverage = hit / Math.max(ct.length, 1);
  let score = overlap * 60 + coverage * 20;
  const dist = levenshtein(q, c);
  const ratio = 1 - dist / Math.max(q.length, c.length);
  if (ratio >= 0.75) score = Math.max(score, ratio * 85);
  return score;
}

export interface FeatureMatch {
  feature: FeatureEntry;
  score: number;
}

/** Minimum score for a feature to count as a match at all. */
const MIN_MATCH_SCORE = 35;

/**
 * Rank features against a name, id or alias. An exact id/name/alias scores
 * 100; otherwise token overlap and edit distance decide, with description
 * words as a weak tiebreaker.
 */
export function lookupFeature(map: FeatureMap, query: string, limit = 3): FeatureMatch[] {
  const q = query.trim();
  if (!q) return [];
  const scored: FeatureMatch[] = [];
  for (const feature of map.features) {
    if (feature.id === q.toLowerCase()) {
      scored.push({ feature, score: 100 });
      continue;
    }
    const labels = [feature.name, feature.id, ...feature.aliases];
    let best = Math.max(...labels.map((l) => scoreLabel(q, l)));
    if (best < 100 && feature.description) {
      const qt = tokens(q).filter((t) => t.length > 2);
      const dt = new Set(tokens(feature.description));
      const hits = qt.filter((t) => dt.has(t)).length;
      if (qt.length) best = Math.max(best, (hits / qt.length) * 40);
    }
    if (best >= MIN_MATCH_SCORE) scored.push({ feature, score: Math.round(best) });
  }
  scored.sort((a, b) => b.score - a.score || a.feature.name.localeCompare(b.feature.name));
  return scored.slice(0, Math.max(1, limit));
}

export function listFeatures(map: FeatureMap): Array<{ id: string; name: string }> {
  return map.features.map((f) => ({ id: f.id, name: f.name }));
}

function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') {
          i++;
          re += '(?:.*/)?';
        } else {
          re += '.*';
        }
      } else {
        re += '[^/]*';
      }
    } else if (ch === '?') {
      re += '[^/]';
    } else {
      re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${re}$`);
}

/** Features whose `paths` globs own `filePath` (repo-relative, forward slashes). */
export function featuresForPath(map: FeatureMap, filePath: string): FeatureEntry[] {
  const p = filePath.replace(/\\/g, '/').replace(/^\.\//, '');
  return map.features.filter((f) => f.paths.some((g) => globToRegExp(g).test(p)));
}

/** A route as comparable segments: no origin, query or trailing slash, `/#/` hashes decoded. */
function routeSegments(route: string): string[] | null {
  let path = route.trim().replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, '');
  const hash = path.indexOf('#/');
  if (hash >= 0) path = path.slice(hash + 1);
  path = path.split(/[?#]/)[0];
  try {
    path = decodeURIComponent(path);
  } catch {
    return null;
  }
  return path.startsWith('/') ? path.split('/').filter(Boolean) : null;
}

/** `:id`, `[id]`, `{id}`, `<id>` or `*` in a mapped route stands for any segment. */
const ROUTE_PARAMETER = /^(?::.+|\[.+\]|\{.+\}|<.+>|\*)$/;

function routeMatches(mapped: string, segments: string[]): boolean {
  const pattern = routeSegments(mapped);
  return (
    pattern !== null &&
    pattern.length === segments.length &&
    pattern.every((p, i) => p === segments[i] || ROUTE_PARAMETER.test(p))
  );
}

/**
 * The one feature the hints point at: by its id or exact name, its route, or a
 * file it owns. Null when nothing matches or several features still do.
 */
export function featureForSignal(
  map: FeatureMap,
  hints: { feature?: string | null; route?: string | null; path?: string | null },
): FeatureEntry | null {
  const named = hints.feature?.trim().toLowerCase();
  if (named) {
    const byName = map.features.filter(
      (f) =>
        f.id === named || [f.name, ...f.aliases].some((label) => label.toLowerCase() === named),
    );
    if (byName.length === 1) return byName[0];
  }
  const segments = hints.route ? routeSegments(hints.route) : null;
  const byRoute = segments
    ? map.features.filter((f) => f.route !== null && routeMatches(f.route, segments))
    : [];
  const byPath = hints.path ? featuresForPath(map, hints.path) : [];
  const both = byRoute.filter((f) => byPath.includes(f));
  return [both, byRoute, byPath].find((matches) => matches.length === 1)?.[0] ?? null;
}

// ── ReAct observation ─────────────────────────────────────────────────────

export const FEATURES_REACT_OPS = new Set(['lookup', 'list']);

/** One feature as markdown: route, steps, proof and paths. */
export function describeFeature(f: FeatureEntry): string {
  const lines = [`### ${f.name} (\`${f.id}\`)`];
  if (f.description) lines.push(f.description);
  if (f.aliases.length) lines.push(`Also called: ${f.aliases.join(', ')}`);
  if (f.route) lines.push(`Route: \`${f.route}\``);
  if (f.requiresSignIn !== undefined) {
    lines.push(f.requiresSignIn ? 'Only after signing in.' : 'Open without signing in.');
  }
  if (f.signUp) lines.push('This is the sign-up page.');
  lines.push('How a user reaches it:', ...f.steps.map((s, i) => `${i + 1}. ${s}`));
  lines.push('Proof it works:', ...f.proof.map((s) => `- ${s}`));
  if (f.paths.length) lines.push(`Owned paths: ${f.paths.map((p) => `\`${p}\``).join(', ')}`);
  return lines.join('\n');
}

export interface FeaturesReactResult {
  markdown: string;
  hostExit: number;
  hostDetail: string;
}

/** Run one `features` ReAct action against the map under `root`. */
export async function runFeaturesReactStep(
  root: string | null,
  action: { op: string; query?: string },
): Promise<FeaturesReactResult> {
  const header = '## Feature map';
  if (!root) {
    return {
      markdown: `${header}\nNo project checkout is available to read \`${FEATURE_MAP_RELATIVE_PATH}\` from.`,
      hostExit: 2,
      hostDetail: 'no_root',
    };
  }
  const loaded = await loadFeatureMap(root);
  if (!loaded.exists) {
    return {
      markdown: `${header}\nThis project has no \`${FEATURE_MAP_RELATIVE_PATH}\` yet. Add one (version: 1, features: [...]) or edit it in project settings.`,
      hostExit: 2,
      hostDetail: 'missing',
    };
  }
  if (!loaded.map) {
    const e = loaded.error!;
    const where = [e.line ? `line ${e.line}` : null, e.path ? `at \`${e.path}\`` : null]
      .filter(Boolean)
      .join(', ');
    return {
      markdown: `${header}\n\`${FEATURE_MAP_RELATIVE_PATH}\` is malformed${where ? ` (${where})` : ''}: ${e.message}`,
      hostExit: 1,
      hostDetail: 'malformed',
    };
  }
  const map = loaded.map;
  if (action.op === 'list') {
    const body = map.features.length
      ? map.features.map((f) => `- ${f.name} (\`${f.id}\`)`).join('\n')
      : '(no features defined)';
    return {
      markdown: `${header}: ${map.features.length} features\n${body}\nLook one up with {"tool":"features","op":"lookup","query":"<name or id>"}.`,
      hostExit: 0,
      hostDetail: 'list',
    };
  }
  const query = action.query ?? '';
  const matches = lookupFeature(map, query);
  if (matches.length === 0) {
    return {
      markdown: `${header}\nNo feature matches "${query}". Use {"tool":"features","op":"list"} to see every name.`,
      hostExit: 2,
      hostDetail: 'no_match',
    };
  }
  const [top, ...rest] = matches;
  const others = rest.length
    ? `\n\nOther close matches: ${rest.map((m) => `${m.feature.name} (\`${m.feature.id}\`)`).join(', ')}`
    : '';
  return {
    markdown: `${header} lookup "${query}"\n${describeFeature(top.feature)}${others}`,
    hostExit: 0,
    hostDetail: top.feature.id,
  };
}

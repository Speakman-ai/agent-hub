/**
 * Secrets allowlist entries as gitleaks evaluates them, and the check that
 * decides which entries a scan may use.
 *
 * The check asks gitleaks itself, so Go's regexp and the template functions
 * the scan uses are the judge, not a TypeScript copy of them. gitleaks scans a
 * small probe tree we write (a fixed set of paths, and a file of
 * secret-shaped strings found by one probe rule) with a template that
 * evaluates every entry on every probe. An entry is refused when gitleaks
 * cannot compile it, or when it matches every probe path (a path entry) or
 * every probe secret (any other entry): such a pattern would hide all
 * findings. The TypeScript check in `shared/utils/secretsAllowlist.ts` runs
 * first and gives the editor its feedback; this one is the gate.
 */

import { createHash } from 'crypto';
import { mkdir, mkdtemp, writeFile } from 'fs/promises';
import os from 'os';
import path from 'path';
import {
  PATH_PROBES,
  SECRET_PROBES,
  type AllowlistKind,
  type AllowlistRegexTarget,
  type SecretsAllowlistConfig,
} from '../../../shared/utils/secretsAllowlist.js';
import { removeTree } from '../remove-tree.js';
import { runScanner } from '../scanner-exec.js';
import type { ToolFailureReason } from '../tool-runner.js';

/** One allowlist pattern, as the report template evaluates it. */
export interface AllowlistEntry {
  source: 'hub' | 'repo';
  kind: AllowlistKind;
  pattern: string;
  /** Regex entries only: what the regex is matched against. */
  target?: AllowlistRegexTarget;
}

/**
 * Template condition for one entry. The pattern is a Go string literal: the
 * validator refuses control characters and lone surrogates, so the JSON
 * escaping of `"` and `\` is the whole of it. `mustRegexMatch` makes a
 * pattern gitleaks cannot compile an error (a failed run) instead of a panic.
 */
export function allowlistCondition(entry: AllowlistEntry): string {
  const lit = JSON.stringify(entry.pattern);
  if (entry.kind === 'path') return `mustRegexMatch ${lit} (trimPrefix "./" $f.File)`;
  if (entry.kind === 'stopword') {
    return `contains ${JSON.stringify(entry.pattern.toLowerCase())} (lower $f.Secret)`;
  }
  const field = entry.target === 'match' ? 'Match' : entry.target === 'line' ? 'Line' : 'Secret';
  return `mustRegexMatch ${lit} $f.${field}`;
}

/** The secret every path probe file holds. */
const PATH_PROBE_SECRET = 'path-probe-value';
const SECRETS_FILE = 'probe-secrets.txt';

const PROBE_CONFIG = `[[rules]]
id = "allowlist-probe"
regex = '''@@(.+?)@@'''
secretGroup = 1
`;

function probeTemplate(entries: readonly AllowlistEntry[]): string {
  const allow = entries.map((e, i) => `{{ if ${allowlistCondition(e)} }}${i},{{ end }}`).join('');
  return `[{{- range $i, $f := . }}{{ if $i }},{{ end }}
{"Secret":{{ toJson $f.Secret }},"Allow":"${allow}"}
{{- end }}]
`;
}

export interface AllowlistCheckOptions {
  bin: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export type AllowlistCheck =
  | { ok: true; refused: Map<number, string> }
  | { ok: false; reason: ToolFailureReason; message: string };

interface ProbeRow {
  Secret?: unknown;
  Allow?: unknown;
}

const CACHE_LIMIT = 50;
const cache = new Map<string, Map<number, string>>();

function cacheKey(bin: string, entries: readonly AllowlistEntry[]): string {
  const h = createHash('sha256').update(bin);
  for (const e of entries) h.update(`\0${e.kind}\0${e.target ?? ''}\0${e.pattern}`);
  return h.digest('hex');
}

/**
 * Which entries gitleaks refuses or finds overbroad, keyed by index, with
 * why. A run that fails for a reason other than a pattern (gitleaks missing,
 * a timeout, an incomplete probe report) is returned as is: the caller must
 * not use unchecked entries.
 */
export async function checkAllowlistEntries(
  entries: readonly AllowlistEntry[],
  opts: AllowlistCheckOptions,
): Promise<AllowlistCheck> {
  if (entries.length === 0) return { ok: true, refused: new Map() };
  const key = cacheKey(opts.bin, entries);
  const cached = cache.get(key);
  if (cached) return { ok: true, refused: new Map(cached) };

  const root = await mkdtemp(path.join(os.tmpdir(), 'agenthub-allowlist-check-'));
  try {
    const tree = path.join(root, 'tree');
    const files = path.join(root, 'files');
    await mkdir(tree, { mode: 0o700 });
    await mkdir(files, { mode: 0o700 });
    for (const probe of PATH_PROBES) {
      const full = path.join(tree, probe);
      await mkdir(path.dirname(full), { recursive: true, mode: 0o700 });
      await writeFile(full, `value = "@@${PATH_PROBE_SECRET}@@"\n`);
    }
    await writeFile(
      path.join(tree, SECRETS_FILE),
      SECRET_PROBES.map((p) => `value = "@@${p}@@"`).join('\n') + '\n',
    );
    const configPath = path.join(files, 'probe.toml');
    await writeFile(configPath, PROBE_CONFIG, { mode: 0o600 });

    let runs = 0;
    const evaluate = async (
      idxs: number[],
    ): Promise<
      { ok: true; rows: ProbeRow[] } | { ok: false; reason: ToolFailureReason; message: string }
    > => {
      const templatePath = path.join(files, `probe-${runs++}.tmpl`);
      await writeFile(templatePath, probeTemplate(idxs.map((i) => entries[i])), { mode: 0o600 });
      const result = await runScanner<unknown>({
        engine: 'gitleaks',
        bin: opts.bin,
        target: tree,
        timeoutMs: opts.timeoutMs,
        signal: opts.signal,
        gitleaksConfigPath: configPath,
        gitleaksReportTemplate: templatePath,
      });
      if (!result.ok) return { ok: false, reason: result.reason, message: result.message };
      if (!Array.isArray(result.json)) {
        return { ok: false, reason: 'failed', message: 'allowlist probe report is not a list' };
      }
      return { ok: true, rows: result.json as ProbeRow[] };
    };

    const refused = new Map<number, string>();
    const judge = (idxs: number[], rows: ProbeRow[]): string | null => {
      const pathRows = rows.filter((r) => r.Secret === PATH_PROBE_SECRET);
      const secretRows = rows.filter(
        (r) => typeof r.Secret === 'string' && SECRET_PROBES.includes(r.Secret),
      );
      // Every probe must have been seen, or "matches every probe" means nothing.
      if (
        pathRows.length !== PATH_PROBES.length ||
        new Set(secretRows.map((r) => r.Secret)).size !== SECRET_PROBES.length
      ) {
        return 'allowlist probe scan did not report every probe';
      }
      const has = (r: ProbeRow, j: number) =>
        typeof r.Allow === 'string' && r.Allow.split(',').includes(String(j));
      idxs.forEach((entryIdx, j) => {
        const e = entries[entryIdx];
        const relevant = e.kind === 'path' ? pathRows : secretRows;
        if (relevant.every((r) => has(r, j))) {
          refused.set(
            entryIdx,
            e.kind === 'path' ? 'would match every file' : 'would match every secret',
          );
        }
      });
      return null;
    };

    // A pattern gitleaks cannot compile fails the whole run, so a failed run
    // is split until the failing entries stand alone.
    const visit = async (idxs: number[]): Promise<AllowlistCheck | null> => {
      const out = await evaluate(idxs);
      if (out.ok) {
        const problem = judge(idxs, out.rows);
        return problem ? { ok: false, reason: 'failed', message: problem } : null;
      }
      if (out.reason !== 'failed') return out;
      if (idxs.length === 1) {
        refused.set(idxs[0], 'is not a pattern gitleaks accepts');
        return null;
      }
      const mid = Math.ceil(idxs.length / 2);
      return (await visit(idxs.slice(0, mid))) ?? (await visit(idxs.slice(mid)));
    };

    const all = entries.map((_, i) => i);
    const first = await evaluate(all);
    let failure: AllowlistCheck | null = null;
    if (first.ok) {
      const problem = judge(all, first.rows);
      if (problem) failure = { ok: false, reason: 'failed', message: problem };
    } else if (first.reason !== 'failed') {
      failure = first;
    } else {
      // Tell a broken gitleaks from a bad pattern before blaming patterns.
      const baseline = await evaluate([]);
      if (!baseline.ok) failure = baseline;
      else failure = await visit(all);
    }
    if (failure) return failure;
    if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value as string);
    cache.set(key, new Map(refused));
    return { ok: true, refused };
  } finally {
    await removeTree(root);
  }
}

/** Test hook: forget cached checks. */
export function clearAllowlistCheckCache(): void {
  cache.clear();
}

const HUB_LISTS: ReadonlyArray<{ key: 'paths' | 'regexes' | 'stopwords'; kind: AllowlistKind }> = [
  { key: 'paths', kind: 'path' },
  { key: 'regexes', kind: 'regex' },
  { key: 'stopwords', kind: 'stopword' },
];

/**
 * Why gitleaks refuses a Hub allowlist about to be saved, naming the entry,
 * or null. When gitleaks cannot run here the setting is saved on the
 * TypeScript check alone: every scan checks its entries again with gitleaks.
 */
export async function hubAllowlistRefusal(
  cfg: SecretsAllowlistConfig,
  opts: AllowlistCheckOptions,
  check: typeof checkAllowlistEntries = checkAllowlistEntries,
): Promise<string | null> {
  const entries: AllowlistEntry[] = [];
  const labels: string[] = [];
  for (const { key, kind } of HUB_LISTS) {
    (cfg[key] ?? []).forEach((pattern, i) => {
      entries.push({
        source: 'hub',
        kind,
        pattern,
        ...(kind === 'regex' ? { target: 'secret' } : {}),
      });
      labels.push(`securityScan.secretsAllowlist.${key}[${i}]`);
    });
  }
  const result = await check(entries, opts);
  if (!result.ok) return null;
  const first = [...result.refused.keys()].sort((a, b) => a - b)[0];
  return first === undefined ? null : `${labels[first]} ${result.refused.get(first)}`;
}

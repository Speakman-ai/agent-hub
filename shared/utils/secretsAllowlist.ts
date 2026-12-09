/**
 * Secrets allowlist: the patterns a project owner sets so known false
 * positives of the secrets scanner are suppressed in bulk. The server
 * validates the project setting and the repo's `.gitleaks.toml` allowlist
 * entries with these rules, and the Security page uses them to check the
 * editor before saving.
 *
 * Paths and regexes follow gitleaks' allowlist semantics: they are Go (RE2)
 * regular expressions, a path one matched against the repo-relative file
 * path, a regex one against the secret. gitleaks evaluates them, so a pattern
 * never runs in a backtracking engine, and neither do the checks here
 * (`goRegexLite.ts`), which make sure gitleaks accepts it and that it does
 * not match everything.
 */

import { compileGoRegex } from './goRegexLite.js';

export type AllowlistKind = 'path' | 'regex' | 'stopword';
/** What a regex is matched against (gitleaks `regexTarget`). */
export type AllowlistRegexTarget = 'secret' | 'match' | 'line';

export interface SecretsAllowlistConfig {
  /** Also apply the `[allowlist]` tables of the repo's `.gitleaks.toml`. */
  useRepoAllowlist?: boolean;
  paths?: string[];
  regexes?: string[];
  stopwords?: string[];
}

export const MAX_ALLOWLIST_ENTRIES = 100;
export const MAX_ALLOWLIST_PATTERN_LENGTH = 200;
export const MIN_STOPWORD_LENGTH = 4;

/** `dismissed_by` of a finding the allowlist suppressed. */
export const ALLOWLIST_DISMISSED_BY = 'allowlist';
export const ALLOWLIST_REASON_PREFIX = 'allowlisted: ';

const LIST_KEYS: ReadonlyArray<{ key: 'paths' | 'regexes' | 'stopwords'; kind: AllowlistKind }> = [
  { key: 'paths', kind: 'path' },
  { key: 'regexes', kind: 'regex' },
  { key: 'stopwords', kind: 'stopword' },
];

/** Strings a path pattern must not match all of. */
export const PATH_PROBES: readonly string[] = [
  'a',
  'A',
  '0',
  'src/app.ts',
  'config/.env',
  '.github/workflows/ci.yml',
  'README.md',
  'x/y/z.go',
];

/** Secret-shaped strings a regex or stopword must not match all of. */
export const SECRET_PROBES: readonly string[] = [
  'AKIAIOSFODNN7EXAMPLE',
  'ghp_0123456789abcdefABCDEF',
  'xoxb-1234-5678-abcd',
  'pk_demo_4eC39HqLyjWDarjtT1zdp7dc',
  '-----BEGIN PRIVATE KEY-----',
  'hunter2',
  'Zq9',
];

/**
 * Control characters and lone surrogates. Refusing them keeps a pattern a
 * plain Go string literal when the server quotes it into gitleaks' template.
 */
function hasBadChars(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return true;
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = s.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/** Why `value` cannot be an allowlist entry of `kind`, or null when it can. */
export function allowlistEntryError(kind: AllowlistKind, value: unknown): string | null {
  if (typeof value !== 'string') return 'must be a string';
  const trimmed = value.trim();
  if (!trimmed) return 'is empty';
  if (value.length > MAX_ALLOWLIST_PATTERN_LENGTH) {
    return `is longer than ${MAX_ALLOWLIST_PATTERN_LENGTH} characters`;
  }
  if (hasBadChars(value)) {
    return 'has control or invalid characters';
  }
  if (kind === 'stopword') {
    if (trimmed.length < MIN_STOPWORD_LENGTH) {
      return `must be at least ${MIN_STOPWORD_LENGTH} characters`;
    }
    const word = value.toLowerCase();
    if (SECRET_PROBES.every((p) => p.toLowerCase().includes(word))) {
      return 'would match every secret';
    }
    return null;
  }
  // Checked with Go's semantics (`\A`, `\z`, `$` differ from JavaScript) in
  // a matcher that cannot backtrack: repo patterns reach this during scans.
  const compiled = compileGoRegex(value);
  if (!compiled.ok) return compiled.error;
  const probes = kind === 'path' ? PATH_PROBES : SECRET_PROBES;
  if (probes.every((p) => compiled.re.test(p))) {
    return kind === 'path' ? 'would match every file' : 'would match every secret';
  }
  return null;
}

export type ValidatedAllowlist =
  | { ok: true; value: SecretsAllowlistConfig }
  | { ok: false; error: string };

/**
 * Validate a `securityScan.secretsAllowlist` value. Entries are trimmed of
 * nothing (a pattern is taken as written) but de-duplicated; empty lists are
 * dropped.
 */
export function validateSecretsAllowlist(raw: unknown): ValidatedAllowlist {
  const field = 'securityScan.secretsAllowlist';
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, error: `${field} must be an object` };
  }
  const obj = raw as Record<string, unknown>;
  const allowed = new Set(['useRepoAllowlist', 'paths', 'regexes', 'stopwords']);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) return { ok: false, error: `${field}.${key} is not a known setting` };
  }
  const value: SecretsAllowlistConfig = {};
  if (obj.useRepoAllowlist !== undefined) {
    if (typeof obj.useRepoAllowlist !== 'boolean') {
      return { ok: false, error: `${field}.useRepoAllowlist must be a boolean` };
    }
    value.useRepoAllowlist = obj.useRepoAllowlist;
  }
  for (const { key, kind } of LIST_KEYS) {
    const list = obj[key];
    if (list === undefined) continue;
    if (!Array.isArray(list)) return { ok: false, error: `${field}.${key} must be a list` };
    if (list.length > MAX_ALLOWLIST_ENTRIES) {
      return { ok: false, error: `${field}.${key} has more than ${MAX_ALLOWLIST_ENTRIES} entries` };
    }
    const seen = new Set<string>();
    for (const [i, entry] of list.entries()) {
      const err = allowlistEntryError(kind, entry);
      if (err) return { ok: false, error: `${field}.${key}[${i}] ${err}` };
      seen.add(entry as string);
    }
    if (seen.size) value[key] = [...seen];
  }
  return { ok: true, value };
}

/** The project's allowlist setting, or an empty one. */
export function readSecretsAllowlist(project: unknown): SecretsAllowlistConfig {
  const raw = (project as { securityScan?: { secretsAllowlist?: unknown } } | null | undefined)
    ?.securityScan?.secretsAllowlist;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const r = raw as Record<string, unknown>;
  const strings = (v: unknown) =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  return {
    useRepoAllowlist: r.useRepoAllowlist === true,
    paths: strings(r.paths),
    regexes: strings(r.regexes),
    stopwords: strings(r.stopwords),
  };
}

/** True when any suppression is configured. */
export function secretsAllowlistActive(cfg: SecretsAllowlistConfig): boolean {
  return !!(
    cfg.useRepoAllowlist ||
    cfg.paths?.length ||
    cfg.regexes?.length ||
    cfg.stopwords?.length
  );
}

/**
 * Dismiss reason of a finding a Project allowlist entry suppressed. Repo
 * entries are named by a hash instead (the server's own reason), since a
 * repo pattern can be the very secret it allowlists.
 */
export function hubAllowlistReason(kind: AllowlistKind, pattern: string): string {
  return `${ALLOWLIST_REASON_PREFIX}${kind} ${pattern}`;
}

/** Findings each Hub entry currently suppresses, keyed by its dismiss reason. */
export function allowlistSuppressedCounts(findings: unknown): Map<string, number> {
  const counts = new Map<string, number>();
  if (!Array.isArray(findings)) return counts;
  for (const f of findings as Array<Record<string, unknown>>) {
    if (f?.status !== 'dismissed' || f?.dismissed_by !== ALLOWLIST_DISMISSED_BY) continue;
    const reason = typeof f.dismiss_reason === 'string' ? f.dismiss_reason : '';
    counts.set(reason, (counts.get(reason) ?? 0) + 1);
  }
  return counts;
}

/** Editor text per list: one pattern per line. */
export interface SecretsAllowlistDraft {
  useRepoAllowlist: boolean;
  paths: string;
  regexes: string;
  stopwords: string;
}

export function allowlistDraftFrom(cfg: SecretsAllowlistConfig): SecretsAllowlistDraft {
  return {
    useRepoAllowlist: cfg.useRepoAllowlist === true,
    paths: (cfg.paths ?? []).join('\n'),
    regexes: (cfg.regexes ?? []).join('\n'),
    stopwords: (cfg.stopwords ?? []).join('\n'),
  };
}

function draftLines(text: string): string[] {
  return text
    .split('\n')
    .map((l) => l.replace(/\r$/, ''))
    .filter((l) => l.trim() !== '');
}

/** One message per bad line, e.g. `Line 2: would match every file`. */
export function allowlistDraftErrors(kind: AllowlistKind, text: string): string[] {
  const errors: string[] = [];
  const lines = text.split('\n');
  if (draftLines(text).length > MAX_ALLOWLIST_ENTRIES) {
    errors.push(`At most ${MAX_ALLOWLIST_ENTRIES} entries`);
  }
  lines.forEach((raw, i) => {
    const line = raw.replace(/\r$/, '');
    if (line.trim() === '') return;
    const err = allowlistEntryError(kind, line);
    if (err) errors.push(`Line ${i + 1}: ${err}`);
  });
  return errors;
}

/** The PATCH value for a draft: null when it suppresses nothing. */
export function allowlistFromDraft(draft: SecretsAllowlistDraft): SecretsAllowlistConfig | null {
  const cfg: SecretsAllowlistConfig = {};
  if (draft.useRepoAllowlist) cfg.useRepoAllowlist = true;
  const paths = [...new Set(draftLines(draft.paths))];
  const regexes = [...new Set(draftLines(draft.regexes))];
  const stopwords = [...new Set(draftLines(draft.stopwords))];
  if (paths.length) cfg.paths = paths;
  if (regexes.length) cfg.regexes = regexes;
  if (stopwords.length) cfg.stopwords = stopwords;
  return secretsAllowlistActive(cfg) ? cfg : null;
}

/** Findings suppressed by the repo's `.gitleaks.toml` entries, summed. */
export function repoAllowlistSuppressedCount(counts: Map<string, number>): number {
  let n = 0;
  for (const [reason, c] of counts) {
    if (reason.startsWith(`${ALLOWLIST_REASON_PREFIX}repo .gitleaks.toml `)) n += c;
  }
  return n;
}

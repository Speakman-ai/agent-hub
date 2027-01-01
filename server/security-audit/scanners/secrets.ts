/**
 * Secrets scanner: gitleaks over the exported repo tree.
 *
 * No secret ever leaves the gitleaks process. Instead of `--redact` (which
 * blanks the secret before anything can use it) gitleaks writes its report
 * through {@link GITLEAKS_REPORT_TEMPLATE}, which emits only the secret's
 * SHA-256, its byte length and its first 4 bytes, never the secret, the
 * match or the line. The fingerprint hashes file, rule and that SHA-256, so
 * it changes when the secret does and not when it moves, with no need to
 * read the secret back from the file.
 *
 * Built-in rules and a repo's own `.gitleaks.toml` rules are two scanners in
 * the `secret` category, `gitleaks` and `gitleaks-repo-rules`, each with its
 * own runs and fixed sweep. The built-in one uses gitleaks' default rules and
 * nothing from the tree (`scanner-exec.ts` neutralizes `.gitleaksignore` and
 * `gitleaks:allow`), so the repo cannot hide, replace or crowd out a
 * built-in finding, and a failure of the repo rules never costs one. The
 * repo-rules scanner runs only the repo's detection rules, from a config
 * written outside the tree. Nothing the repo wrote reaches a finding: repo
 * rules get a fixed description and a hashed `repo-rule-` id, and their
 * global allowlists, `[extend]`, `required`, `skipReport`, descriptions and
 * tags are never copied.
 *
 * False positives are dismissed one by one on the Security page, or in bulk
 * by the project's secrets allowlist (see {@link allowlistEntries}).
 */

import { createHash } from 'crypto';
import { lstat, mkdtemp, readFile, writeFile } from 'fs/promises';
import os from 'os';
import path from 'path';
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml';
import config from '../../config.js';
import type { Severity } from '../types.js';
import type { ScanContext, ScanFindingInput, ScanRunResult, Scanner } from '../scan-types.js';
import {
  allowlistEntryError,
  hubAllowlistReason,
  MAX_ALLOWLIST_ENTRIES,
  type AllowlistKind,
  type AllowlistRegexTarget,
  type SecretsAllowlistConfig,
} from '../../../shared/utils/secretsAllowlist.js';
import { removeTree } from '../remove-tree.js';
import {
  allowlistCondition,
  checkAllowlistEntries,
  type AllowlistEntry,
} from './allowlist-gitleaks.js';

export type { AllowlistEntry };
import { runScanner } from '../scanner-exec.js';
import { toolVersion, type ToolFailureReason } from '../tool-runner.js';

/*
 * Why the allowlist is not handed to gitleaks as an `[allowlist]`: gitleaks
 * would drop the finding from its report, the fixed sweep would then call it
 * fixed, and nothing would show which entry hid what. Instead gitleaks runs
 * with its built-in config, the report template says which entries match
 * each finding, and the store records a matched finding as dismissed with
 * reason `allowlisted: <entry>`. Suppression stays visible, and removing an
 * entry reopens its findings on the next scan. Nothing from the repo reaches
 * gitleaks' config this way, only patterns quoted into our own template.
 */

/**
 * gitleaks report template (Go text/template with sprig). Every use of
 * `.Secret` goes through `sha256sum`, `len` or a 4-byte `trunc` taken only
 * from secrets of 12 bytes or more; nothing else of the secret, `.Match` or
 * `.Line` is written. `toJson` escapes every string.
 *
 * With allowlist entries, `Allow` lists the indexes of the entries that match
 * the finding (`"0,3,"`). The patterns are evaluated here, inside gitleaks,
 * because only gitleaks holds the secret, and in Go's RE2, so a pattern
 * cannot backtrack for long. Only our own digits are written.
 */
export function gitleaksReportTemplate(entries: readonly AllowlistEntry[] = []): string {
  const allow = entries.length
    ? `,"Allow":"${entries.map((e, i) => `{{ if ${allowlistCondition(e)} }}${i},{{ end }}`).join('')}"`
    : '';
  return `[{{- range $i, $f := . }}{{ if $i }},{{ end }}
{"RuleID":{{ toJson $f.RuleID }},"Description":{{ toJson $f.Description }},"File":{{ toJson $f.File }},"StartLine":{{ $f.StartLine }},"EndLine":{{ $f.EndLine }},"SecretSha256":{{ toJson (sha256sum $f.Secret) }},"SecretLength":{{ len $f.Secret }},"SecretPrefix":{{ if ge (len $f.Secret) 12 }}{{ toJson (trunc 4 $f.Secret) }}{{ else }}""{{ end }},"Encoded":{{ if $f.Tags }}{{ regexMatch "(^| )decoded:" (join " " $f.Tags) }}{{ else }}false{{ end }}${allow}}
{{- end }}]
`;
}

export const GITLEAKS_REPORT_TEMPLATE = gitleaksReportTemplate();

/** One entry of the report {@link GITLEAKS_REPORT_TEMPLATE} writes. */
export interface GitleaksResult {
  RuleID?: string;
  Description?: string;
  File?: string;
  StartLine?: number;
  EndLine?: number;
  /** Hex SHA-256 of the secret's bytes. */
  SecretSha256?: string;
  /** Length of the secret in bytes. */
  SecretLength?: number;
  /** First 4 bytes of a secret of 12 bytes or more, else empty. */
  SecretPrefix?: string;
  /** True when gitleaks had to decode the text to find the secret. */
  Encoded?: boolean;
  /** Indexes of the allowlist entries that match, comma-terminated. */
  Allow?: string;
}

/** A gitleaks run that failed for a reason other than a missing binary. */
export class SecretScanError extends Error {
  constructor(
    readonly reason: ToolFailureReason,
    message: string,
  ) {
    super(message);
    this.name = 'SecretScanError';
  }
}

/**
 * Control ids are `<framework>-<control>`, the format `scan-types.ts`
 * documents: `SOC2-CC6.1`, `CIS-AWS-1.14`. Every hardcoded secret breaks
 * logical access control (CC6.1); AWS keys also fail CIS AWS Foundations 1.14
 * (access keys rotated), since a committed key is long-lived by nature.
 */
export const SOC2_LOGICAL_ACCESS = 'SOC2-CC6.1';
export const CIS_AWS_ACCESS_KEY_ROTATION = 'CIS-AWS-1.14';

interface RuleClass {
  match: RegExp;
  label: string;
  severity: Severity;
  controls?: string[];
}

/**
 * Severity by gitleaks rule id, first match wins. Private keys and keys for
 * cloud, payment and code-hosting or chat providers are critical; anything
 * else (generic api keys, passwords, JWTs) is high.
 */
export const SECRET_RULE_CLASSES: readonly RuleClass[] = [
  { match: /private-key/, label: 'Private key', severity: 'critical' },
  {
    match: /^aws-/,
    label: 'AWS credential',
    severity: 'critical',
    controls: [CIS_AWS_ACCESS_KEY_ROTATION],
  },
  { match: /^gcp-/, label: 'Google Cloud credential', severity: 'critical' },
  { match: /^azure-/, label: 'Azure credential', severity: 'critical' },
  {
    match: /^(alibaba|digitalocean|heroku|linode|scaleway|cloudflare|hashicorp|vault)-/,
    label: 'Cloud provider credential',
    severity: 'critical',
  },
  { match: /^stripe-/, label: 'Stripe key', severity: 'critical' },
  {
    match: /^(square|squarespace|paypal|braintree|adyen|plaid)-/,
    label: 'Payment provider key',
    severity: 'critical',
  },
  { match: /^github-/, label: 'GitHub token', severity: 'critical' },
  { match: /^gitlab-/, label: 'GitLab token', severity: 'critical' },
  { match: /^slack-/, label: 'Slack token', severity: 'critical' },
];

export function classifySecretRule(ruleId: string): {
  label: string;
  severity: Severity;
  controls: string[];
} {
  const cls = SECRET_RULE_CLASSES.find((c) => c.match.test(ruleId));
  if (!cls) return { label: 'Secret', severity: 'high', controls: [SOC2_LOGICAL_ACCESS] };
  return {
    label: cls.label,
    severity: cls.severity,
    controls: [...(cls.controls ?? []), SOC2_LOGICAL_ACCESS],
  };
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/**
 * Identity of a secret finding: file, rule and the secret's own hash, so it
 * survives the line moving and changes when the secret does.
 */
export function secretFingerprint(filePath: string, ruleId: string, secretSha256: string): string {
  return sha256(`${filePath}\0${ruleId}\0${secretSha256}`);
}

/**
 * The stored snippet: the template's 4-byte prefix and a fixed mask. Only
 * the mask when there is no prefix (a short secret) or the 4 bytes cut a
 * character in half (JSON shows that as U+FFFD).
 */
export function maskedSnippet(prefix: string | undefined): string {
  if (!prefix || prefix.includes('�') || Buffer.byteLength(prefix) > 4) return '****';
  return `${prefix}********`;
}

function normalizePath(file: string): string {
  return file.replace(/\\/g, '/').replace(/^(\.\/)+/, '');
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

/** Without it, the line a finding points at shows no credential. */
export const ENCODED_NOTE =
  ' The value on this line is encoded; the credential shows once decoded.';

/**
 * Built-in rules carry gitleaks' own descriptions. A repo rule's description
 * is the repo's text, which could hold the very credential the rule finds, so
 * it is never used (it is not even in the config gitleaks gets).
 */
function findingDescription(
  entry: GitleaksResult,
  ruleId: string,
  source: 'builtin' | 'repo',
): string {
  if (source === 'repo') {
    return `Matched ${ruleId}, a custom rule from the repository's .gitleaks.toml.`;
  }
  return typeof entry.Description === 'string' && entry.Description
    ? entry.Description
    : `gitleaks rule ${ruleId} matched`;
}

/**
 * Dismiss reason of a finding an entry suppressed. A repo entry is named by
 * a hash of its pattern: the pattern is repo text and is often the very test
 * secret it allowlists.
 */
export function allowlistReason(entry: AllowlistEntry): string {
  if (entry.source === 'hub') return hubAllowlistReason(entry.kind, entry.pattern);
  return `allowlisted: repo .gitleaks.toml ${entry.kind} ${sha256(entry.pattern).slice(0, 10)}`;
}

/** The first entry listed in an `Allow` value, or null. */
function firstAllowed(allow: unknown, entries: readonly AllowlistEntry[]): AllowlistEntry | null {
  if (typeof allow !== 'string' || !allow) return null;
  let best: number | null = null;
  for (const part of allow.split(',')) {
    if (!/^\d+$/.test(part)) continue;
    const i = Number(part);
    if (i < entries.length && (best === null || i < best)) best = i;
  }
  return best === null ? null : entries[best];
}

/**
 * Map a report written through {@link gitleaksReportTemplate} to findings.
 * An entry without a secret hash means the report did not come from that
 * template, so the whole report is refused rather than given weaker identities.
 * A finding an allowlist entry matches carries `suppressedBy`; when the same
 * secret appears more than once in a file, every occurrence must match.
 */
export function mapGitleaksReport(
  report: unknown,
  source: 'builtin' | 'repo' = 'builtin',
  entries: readonly AllowlistEntry[] = [],
): ScanFindingInput[] {
  if (!Array.isArray(report)) {
    throw new SecretScanError('failed', 'gitleaks report is not a JSON array');
  }
  const byFingerprint = new Map<string, ScanFindingInput>();
  const suppressed = new Map<string, string | null>();
  for (const raw of report as unknown[]) {
    if (!raw || typeof raw !== 'object') {
      throw new SecretScanError('failed', 'gitleaks report has an entry that is not an object');
    }
    const entry = raw as GitleaksResult;
    if (typeof entry.SecretSha256 !== 'string' || !SHA256_HEX.test(entry.SecretSha256)) {
      throw new SecretScanError('failed', 'gitleaks report entry has no secret hash');
    }
    const ruleId = typeof entry.RuleID === 'string' && entry.RuleID ? entry.RuleID : 'unknown';
    const filePath = typeof entry.File === 'string' ? normalizePath(entry.File) : '';
    const line =
      typeof entry.StartLine === 'number' && entry.StartLine > 0 ? entry.StartLine : undefined;
    const { label, severity, controls } = classifySecretRule(ruleId);
    const finding: ScanFindingInput = {
      ruleId,
      severity,
      title: filePath ? `${label} in ${filePath}` : label,
      description: `${findingDescription(entry, ruleId, source)}${entry.Encoded === true ? ENCODED_NOTE : ''}`,
      ...(filePath ? { filePath } : {}),
      ...(line !== undefined ? { line } : {}),
      fingerprint: secretFingerprint(filePath, ruleId, entry.SecretSha256),
      controls,
      snippet: maskedSnippet(entry.SecretPrefix),
    };
    const allowed = firstAllowed(entry.Allow, entries);
    const reason = allowed ? allowlistReason(allowed) : null;
    const prevReason = suppressed.get(finding.fingerprint);
    suppressed.set(finding.fingerprint, prevReason === undefined ? reason : prevReason && reason);
    // The same secret twice in one file is one finding, at its first line.
    const prev = byFingerprint.get(finding.fingerprint);
    if (!prev || (line !== undefined && (prev.line === undefined || line < prev.line))) {
      byFingerprint.set(finding.fingerprint, finding);
    }
  }
  return [...byFingerprint.values()].map((f) => {
    const reason = suppressed.get(f.fingerprint);
    return reason ? { ...f, suppressedBy: reason } : f;
  });
}

/** Largest repo `.gitleaks.toml` read, and most rules taken from it. */
const MAX_REPO_CONFIG_BYTES = 256 * 1024;
const MAX_REPO_RULES = 100;
export const REPO_RULE_PREFIX = 'repo-';

const RULE_ALLOWLIST_KEYS = [
  'condition',
  'commits',
  'paths',
  'regexTarget',
  'regexes',
  'stopWords',
] as const;

type TomlTable = Record<string, unknown>;

function isTable(v: unknown): v is TomlTable {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** gitleaks reads its config through Viper, whose keys are case-insensitive. */
function pick(table: TomlTable, key: string): unknown {
  const want = key.toLowerCase();
  for (const [k, v] of Object.entries(table)) if (k.toLowerCase() === want) return v;
  return undefined;
}

function stringList(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out = v.filter((x): x is string => typeof x === 'string');
  return out.length ? out : undefined;
}

function ruleAllowlist(v: unknown): TomlTable | null {
  if (!isTable(v)) return null;
  const out: TomlTable = {};
  for (const key of RULE_ALLOWLIST_KEYS) {
    const value = pick(v, key);
    if (typeof value === 'string' && value) out[key] = value;
    else if (stringList(value)) out[key] = stringList(value);
  }
  return Object.keys(out).length ? out : null;
}

/**
 * The id a repo rule is reported under: a hash of the repo's own id. The id
 * reaches the finding, and no readable form can rule out that it is the very
 * credential the rule looks for. The hash is stable, so findings keep their
 * identity across scans.
 */
export function repoRuleId(id: string): string {
  return `${REPO_RULE_PREFIX}rule-${sha256(id).slice(0, 10)}`;
}

function repoRule(v: unknown): TomlTable | null {
  if (!isTable(v)) return null;
  const id = pick(v, 'id');
  if (typeof id !== 'string' || id.length === 0 || id.length > 200) return null;
  const regex = pick(v, 'regex');
  const pathRe = pick(v, 'path');
  if (typeof regex !== 'string' && typeof pathRe !== 'string') return null;
  const rule: TomlTable = { id: repoRuleId(id) };
  if (typeof regex === 'string') rule.regex = regex;
  if (typeof pathRe === 'string') rule.path = pathRe;
  const secretGroup = pick(v, 'secretGroup');
  if (typeof secretGroup === 'number' && Number.isInteger(secretGroup) && secretGroup >= 0) {
    rule.secretGroup = secretGroup;
  }
  const entropy = pick(v, 'entropy');
  if (typeof entropy === 'number' && Number.isFinite(entropy) && entropy >= 0) {
    rule.entropy = entropy;
  }
  const keywords = stringList(pick(v, 'keywords'));
  if (keywords) rule.keywords = keywords;
  // A rule's own allowlist only narrows that repo rule, never a built-in one.
  const many = pick(v, 'allowlists');
  const lists = [pick(v, 'allowlist'), ...(Array.isArray(many) ? many : [])]
    .map(ruleAllowlist)
    .filter((x): x is TomlTable => x !== null);
  if (lists.length) rule.allowlists = lists;
  return rule;
}

/**
 * Why a repo config could not be evaluated. Reported as the run's error, so it
 * holds only our own words, never text from the config.
 */
export type RepoConfigProblem = string;

/**
 * The repo's detection rules from its `.gitleaks.toml`, renamed, with nothing
 * that can hide a finding or reach outside the tree. Every `[[rules]]` entry
 * must be usable: a config we can only partly read is a problem, not fewer
 * rules, since a clean run would mark the dropped rules' findings fixed.
 */
export function repoRulesFromToml(
  repoToml: string,
): { ok: true; rules: TomlTable[] } | { ok: false; problem: RepoConfigProblem } {
  let parsed: TomlTable;
  try {
    parsed = parseToml(repoToml) as TomlTable;
  } catch {
    return { ok: false, problem: '.gitleaks.toml is not valid TOML' };
  }
  const rawRules = pick(parsed, 'rules');
  if (rawRules === undefined) return { ok: true, rules: [] };
  if (!Array.isArray(rawRules)) return { ok: false, problem: '.gitleaks.toml rules is not a list' };
  if (rawRules.length > MAX_REPO_RULES) {
    return { ok: false, problem: `.gitleaks.toml has more than ${MAX_REPO_RULES} rules` };
  }
  const rules: TomlTable[] = [];
  for (const [i, raw] of rawRules.entries()) {
    const rule = repoRule(raw);
    if (!rule) {
      return {
        ok: false,
        problem: `.gitleaks.toml rule ${i + 1} has no usable id, regex or path`,
      };
    }
    rules.push(rule);
  }
  return { ok: true, rules };
}

/** A gitleaks config holding only `rules`: none of gitleaks' built-in ones. */
export function repoOnlyGitleaksConfig(rules: TomlTable[]): string {
  return stringifyToml({ rules });
}

/** {@link repoRulesFromToml} as the repo scan's config, or null when it cannot be evaluated. */
export function buildTrustedGitleaksConfig(repoToml: string): string | null {
  const parsed = repoRulesFromToml(repoToml);
  return parsed.ok ? repoOnlyGitleaksConfig(parsed.rules) : null;
}

const ALLOWLIST_LISTS: ReadonlyArray<{ key: string; kind: AllowlistKind }> = [
  { key: 'paths', kind: 'path' },
  { key: 'regexes', kind: 'regex' },
  { key: 'stopwords', kind: 'stopword' },
];

function regexTarget(v: unknown): AllowlistRegexTarget | null {
  if (v === undefined) return 'secret';
  return v === 'secret' || v === 'match' || v === 'line' ? v : null;
}

/**
 * Suppression patterns from the repo's `.gitleaks.toml`: only the top-level
 * `[allowlist]` table and `[[allowlists]]` entries, and in them only `paths`,
 * `regexes` (with `regexTarget`) and `stopwords`. `[extend]` (a path or URL),
 * `[[rules]]` and rule-level allowlists never suppress a finding, and
 * `commits` are ignored (the scan reads a tree, not history). A table we
 * cannot apply exactly as gitleaks would (`condition = "AND"`, `targetRules`,
 * an unknown `regexTarget`) is skipped, as is any entry the Hub-side list
 * would refuse (one that matches everything, say): skipping can only leave a
 * finding visible, never hide one.
 */
export function repoAllowlistFromToml(repoToml: string): AllowlistEntry[] {
  let parsed: TomlTable;
  try {
    parsed = parseToml(repoToml) as TomlTable;
  } catch {
    return [];
  }
  const many = pick(parsed, 'allowlists');
  const tables = [pick(parsed, 'allowlist'), ...(Array.isArray(many) ? many : [])].filter(isTable);
  const out: AllowlistEntry[] = [];
  const perKind = new Map<AllowlistKind, number>();
  for (const table of tables) {
    const condition = pick(table, 'condition');
    if (condition !== undefined && String(condition).toUpperCase() !== 'OR') continue;
    if (pick(table, 'targetRules') !== undefined) continue;
    const target = regexTarget(pick(table, 'regexTarget'));
    if (!target) continue;
    for (const { key, kind } of ALLOWLIST_LISTS) {
      for (const pattern of stringList(pick(table, key)) ?? []) {
        if ((perKind.get(kind) ?? 0) >= MAX_ALLOWLIST_ENTRIES) break;
        if (allowlistEntryError(kind, pattern)) continue;
        out.push({ source: 'repo', kind, pattern, ...(kind === 'regex' ? { target } : {}) });
        perKind.set(kind, (perKind.get(kind) ?? 0) + 1);
      }
    }
  }
  return out;
}

/**
 * The entries a scan applies: the project's own list, then the repo's when
 * the project opted in. Hub entries are checked again here, since the
 * setting can be edited outside the API.
 */
export function allowlistEntries(
  cfg: SecretsAllowlistConfig | undefined,
  repoToml: string | null,
): AllowlistEntry[] {
  const out: AllowlistEntry[] = [];
  if (!cfg) return out;
  const lists: Array<[string[] | undefined, AllowlistKind]> = [
    [cfg.paths, 'path'],
    [cfg.regexes, 'regex'],
    [cfg.stopwords, 'stopword'],
  ];
  for (const [list, kind] of lists) {
    for (const pattern of (list ?? []).slice(0, MAX_ALLOWLIST_ENTRIES)) {
      if (allowlistEntryError(kind, pattern)) continue;
      out.push({ source: 'hub', kind, pattern, ...(kind === 'regex' ? { target: 'secret' } : {}) });
    }
  }
  if (cfg.useRepoAllowlist && repoToml !== null) out.push(...repoAllowlistFromToml(repoToml));
  return out;
}

type RepoConfig =
  | { kind: 'absent' }
  | { kind: 'present'; text: string }
  | { kind: 'problem'; problem: RepoConfigProblem };

/** The repo's `.gitleaks.toml`: absent only when there is no such entry at all. */
async function readRepoConfig(workdir: string): Promise<RepoConfig> {
  const full = path.join(workdir, '.gitleaks.toml');
  let st;
  try {
    st = await lstat(full);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'absent' };
    return { kind: 'problem', problem: '.gitleaks.toml could not be read' };
  }
  if (!st.isFile()) return { kind: 'problem', problem: '.gitleaks.toml is not a regular file' };
  if (st.size > MAX_REPO_CONFIG_BYTES) {
    return {
      kind: 'problem',
      problem: `.gitleaks.toml is larger than ${MAX_REPO_CONFIG_BYTES} bytes`,
    };
  }
  try {
    return { kind: 'present', text: await readFile(full, 'utf8') };
  } catch {
    return { kind: 'problem', problem: '.gitleaks.toml could not be read' };
  }
}

export interface SecretsScannerOptions {
  /** Binary override; defaults to `config.gitleaksBin`. */
  bin?: string;
  timeoutMs?: number;
}

/** Output cap and finding cap for the repo-rules scan. */
const REPO_SCAN_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const MAX_REPO_FINDINGS = 500;

interface GitleaksRun {
  bin: string;
  target: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  maxOutputBytes?: number;
}

/**
 * One gitleaks run, reporting through {@link gitleaksReportTemplate}. With
 * `rules` it runs only those (no built-in rules), otherwise gitleaks'
 * defaults. The template and config are written to a private dir outside the
 * tree and removed after.
 */
async function runGitleaks(run: GitleaksRun, entries: AllowlistEntry[], rules?: TomlTable[]) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agenthub-gitleaks-run-'));
  try {
    const templatePath = path.join(dir, 'report.tmpl');
    await writeFile(templatePath, gitleaksReportTemplate(entries), { mode: 0o600 });
    let gitleaksConfigPath: string | undefined;
    if (rules) {
      gitleaksConfigPath = path.join(dir, 'gitleaks.toml');
      await writeFile(gitleaksConfigPath, repoOnlyGitleaksConfig(rules), { mode: 0o600 });
    }
    return await runScanner<unknown>({
      engine: 'gitleaks',
      ...run,
      gitleaksReportTemplate: templatePath,
      ...(gitleaksConfigPath ? { gitleaksConfigPath } : {}),
    });
  } finally {
    await removeTree(dir);
  }
}

function failure(reason: ToolFailureReason, message: string): never {
  throw new SecretScanError(reason, message);
}

function unavailableOrThrow(
  result: { reason: ToolFailureReason; message: string },
  entries: readonly AllowlistEntry[],
): ScanRunResult {
  if (result.reason === 'unavailable')
    return { findings: [], unavailable: 'gitleaks not installed' };
  // gitleaks' message about a pattern it refused quotes the pattern, which
  // may be repo text.
  if (result.reason === 'failed' && entries.length) {
    return failure(
      'failed',
      'gitleaks could not run with the secrets allowlist (a pattern it cannot compile?)',
    );
  }
  return failure(result.reason, result.message);
}

/**
 * The allowlist this scan applies. The repo's `.gitleaks.toml` is read only
 * when the project opted in; one that cannot be read adds nothing.
 */
async function scanAllowlist(
  ctx: ScanContext,
  workdir: string,
  bin: string,
  timeoutMs: number | undefined,
): Promise<AllowlistEntry[]> {
  const cfg = ctx.secretsAllowlist;
  if (!cfg) return [];
  let repoToml: string | null = null;
  if (cfg.useRepoAllowlist) {
    const repo = await readRepoConfig(workdir);
    if (repo.kind === 'present') repoToml = repo.text;
  }
  const entries = allowlistEntries(cfg, repoToml);
  if (entries.length === 0) return entries;
  // gitleaks is the judge of every entry: one it cannot compile, or one that
  // matches every probe path or secret, is dropped and leaves findings open.
  const check = await checkAllowlistEntries(entries, { bin, timeoutMs, signal: ctx.signal });
  if (!check.ok) {
    // The scan itself reports the missing binary.
    if (check.reason === 'unavailable') return [];
    // Never scan with unchecked entries; a failed run changes no finding.
    return failure(check.reason, `the secrets allowlist could not be checked (${check.reason})`);
  }
  return entries.filter((_, i) => !check.refused.has(i));
}

async function withVersion(bin: string, findings: ScanFindingInput[]): Promise<ScanRunResult> {
  const version = await toolVersion(bin, ['version']);
  return { findings, ...(version ? { toolVersion: version } : {}) };
}

/**
 * Built-in rules: gitleaks' defaults over the export. Nothing from the repo
 * reaches gitleaks' config; the allowlist is applied through the report
 * template (see {@link gitleaksReportTemplate}).
 */
export function createSecretsScanner(opts: SecretsScannerOptions = {}): Scanner {
  return {
    category: 'secret',
    scanner: 'gitleaks',
    async run(ctx: ScanContext): Promise<ScanRunResult> {
      const workdir = ctx.workdir;
      if (!workdir) return { findings: [], unavailable: 'no repo export to scan' };
      const bin = opts.bin ?? config.gitleaksBin;
      const entries = await scanAllowlist(ctx, workdir, bin, opts.timeoutMs);
      const result = await runGitleaks(
        { bin, target: workdir, timeoutMs: opts.timeoutMs, signal: ctx.signal },
        entries,
      );
      if (!result.ok) return unavailableOrThrow(result, entries);
      return withVersion(bin, mapGitleaksReport(result.json, 'builtin', entries));
    },
  };
}

/**
 * The repo's own `.gitleaks.toml` rules, as a scanner of their own: its runs
 * and its fixed sweep are separate from the built-in scan, so nothing here can
 * cost a built-in finding. A clean run means every repo rule was evaluated:
 * only a repo with no config, or a config with no rules, is clean without
 * running gitleaks (removing the rules fixes their findings). A config that
 * cannot be read, parsed or fully used, a rule gitleaks refuses to load, too
 * much output, too many findings, a timeout or an abort fail the run, so its
 * earlier findings stay open. Errors are our own words: gitleaks' messages
 * about the repo config can quote it.
 */
export function createRepoRulesSecretsScanner(opts: SecretsScannerOptions = {}): Scanner {
  return {
    category: 'secret',
    scanner: 'gitleaks-repo-rules',
    async run(ctx: ScanContext): Promise<ScanRunResult> {
      const workdir = ctx.workdir;
      if (!workdir) return { findings: [], unavailable: 'no repo export to scan' };
      const bin = opts.bin ?? config.gitleaksBin;
      const cfg = await readRepoConfig(workdir);
      if (cfg.kind === 'absent') return { findings: [] };
      if (cfg.kind === 'problem') failure('failed', cfg.problem);
      const parsed = repoRulesFromToml(cfg.text);
      if (!parsed.ok) failure('failed', parsed.problem);
      if (parsed.rules.length === 0) return { findings: [] };
      const entries = await scanAllowlist(ctx, workdir, bin, opts.timeoutMs);
      const result = await runGitleaks(
        {
          bin,
          target: workdir,
          timeoutMs: opts.timeoutMs,
          signal: ctx.signal,
          maxOutputBytes: REPO_SCAN_MAX_OUTPUT_BYTES,
        },
        entries,
        parsed.rules,
      );
      if (!result.ok) {
        if (result.reason === 'unavailable') {
          return { findings: [], unavailable: 'gitleaks not installed' };
        }
        failure(
          result.reason,
          result.reason === 'failed'
            ? `gitleaks could not run the .gitleaks.toml rules (a rule${entries.length ? ' or allowlist pattern' : ''} it cannot load?)`
            : `gitleaks run of the .gitleaks.toml rules ended: ${result.reason}`,
        );
      }
      if (Array.isArray(result.json) && result.json.length > MAX_REPO_FINDINGS) {
        failure(
          'output_too_large',
          `repo gitleaks rules matched more than ${MAX_REPO_FINDINGS} times`,
        );
      }
      const ids = new Set(parsed.rules.map((r) => r.id));
      const own = Array.isArray(result.json)
        ? (result.json as unknown[]).filter(
            // Malformed entries go through, for the mapper to refuse the report.
            (e) => !e || typeof e !== 'object' || ids.has((e as GitleaksResult).RuleID),
          )
        : result.json;
      return withVersion(bin, mapGitleaksReport(own, 'repo', entries));
    },
  };
}

export const secretsScanner: Scanner = createSecretsScanner();
export const repoRulesSecretsScanner: Scanner = createRepoRulesSecretsScanner();
/** Both secret scanners; each records its own run. */
export const secretsScanners: readonly Scanner[] = [secretsScanner, repoRulesSecretsScanner];

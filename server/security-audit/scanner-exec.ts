/**
 * Runs one scanner engine (gitleaks, Opengrep, Trivy, zizmor) over an exported repo
 * tree and parses its JSON report. The tree is the repo's own content, so
 * nothing in it may configure the scan or reach the network:
 *
 * - the engine reads a private mirror built by `scan-tree.ts`, never the
 *   export, with every in-tree control input for that engine neutralized
 *   (ignore files, suppression comments, symlinks, Terraform module sources);
 * - this module builds the whole command line, with trusted configuration
 *   only (rules and configs must be absolute paths outside the export) and
 *   each engine's own config and ignore loading switched off;
 * - every run gets a fresh 0700 dir holding the tree (the cwd; the engine
 *   scans `.`, so paths come out repo-relative) and HOME, removed afterwards.
 */

import { mkdir, mkdtemp, realpath, stat, writeFile } from 'fs/promises';
import os from 'os';
import path from 'path';
import config from '../config.js';
import type { SkippedFile } from './scan-tree.js';
import { prepareScanTree } from './scan-tree-runner.js';
import { removeTree } from './remove-tree.js';
import {
  DEFAULT_TOOL_TIMEOUT_MS,
  parseJsonOutput,
  runTool,
  type RunToolOptions,
  type ToolFailureReason,
} from './tool-runner.js';

export type ScannerEngine = 'gitleaks' | 'opengrep' | 'trivy' | 'zizmor';

export interface RunScannerOptions extends Pick<
  RunToolOptions,
  'timeoutMs' | 'maxOutputBytes' | 'signal'
> {
  engine: ScannerEngine;
  /** Absolute path of the exported tree to scan. */
  target: string;
  /** Opengrep only, required: rule files or dirs, absolute and outside `target`. */
  rulesPaths?: string[];
  /**
   * Path patterns not to scan: Opengrep `--exclude=<pattern>`, Trivy
   * `--skip-dirs <glob>` (relative to the scan root, e.g. `**\/node_modules`).
   */
  excludes?: string[];
  /**
   * Opengrep only: file patterns to scan, `--include=<pattern>` (matched
   * against the file name at any depth, e.g. `compose*.yml`). Default: all.
   */
  includes?: string[];
  /** Trivy only: severities to report, passed as `--severity`. Default: all. */
  severities?: string[];
  /** gitleaks only: trusted config outside `target`. Default: gitleaks' built-in rules. */
  gitleaksConfigPath?: string;
  /**
   * gitleaks only: trusted report template outside `target`. The template
   * decides what of each finding leaves the process, so it replaces
   * `--redact` and the JSON report (redaction would blank the secret before
   * the template could hash it). Default: the redacted JSON report.
   */
  gitleaksReportTemplate?: string;
  /** Binary override; defaults to the engine's configured path. */
  bin?: string;
}

export type ScannerResult<T> =
  | {
      ok: true;
      json: T;
      exitCode: number;
      stderr: string;
      /** Files the engine did not get (archives, oversized files for Trivy). */
      skipped: SkippedFile[];
    }
  | { ok: false; reason: ToolFailureReason; message: string };

/** Flags that keep Trivy off the network and on the checks bundle baked into the image. */
export function trivyOfflineArgs(): string[] {
  return [
    '--cache-dir',
    config.trivyCacheDir,
    '--skip-check-update',
    '--skip-version-check',
    '--disable-telemetry',
  ];
}

export const OPENGREP_OFFLINE_ENV: Readonly<Record<string, string>> = {
  SEMGREP_ENABLE_VERSION_CHECK: '0',
  SEMGREP_SEND_METRICS: 'off',
};

/** gitleaks' own default rules, with nothing from the scanned tree. */
const GITLEAKS_DEFAULT_CONFIG = '[extend]\nuseDefault = true\n';

/**
 * How many layers of base64, hex or percent encoding gitleaks looks through.
 * At 0 it misses a token in an `Authorization: basic` value. Its README and
 * its binary disagree on the default (0 and 5), so the scan does not rely on
 * it. It stops as soon as a layer holds nothing encoded.
 */
export const GITLEAKS_DECODE_DEPTH = 5;

/**
 * Trivy config scanners to run. Ansible is left out: its fetch behaviour on
 * untrusted playbooks is unverified. Plan snapshots are left out: they are
 * zip archives of Terraform sources the scan tree cannot check (archives
 * never reach Trivy's tree anyway). The scan scope needs neither.
 */
export const TRIVY_MISCONFIG_SCANNERS =
  'azure-arm,cloudformation,dockerfile,helm,kubernetes,terraform,terraformplan-json';

/**
 * zizmor flags: offline (no GitHub API, no online audits, no remote inputs),
 * no config file and no ignore comments, workflows only, the auditor persona
 * (it reports `write-all` permissions the regular one leaves out), and the
 * versioned JSON format.
 */
export function zizmorArgs(scanTarget: string): string[] {
  return [
    '--offline',
    '--no-config',
    '--no-ignores',
    '--no-exit-codes',
    '--no-progress',
    '--color',
    'never',
    '--persona',
    'auditor',
    '--min-severity',
    'medium',
    '--collect',
    'workflows',
    '--format',
    'json-v1',
    scanTarget,
  ];
}

class Rejected extends Error {}

function scannerBin(engine: ScannerEngine): string {
  if (engine === 'gitleaks') return config.gitleaksBin;
  if (engine === 'opengrep') return config.opengrepBin;
  if (engine === 'zizmor') return config.zizmorBin;
  return config.trivyBin;
}

/** True when `child` is `parent` or below it. Both must be resolved paths. */
export function isInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  if (rel === '') return true;
  if (path.isAbsolute(rel)) return false;
  // Only a leading `..` component means outside; `..rules.yml` is a name.
  return rel !== '..' && !rel.startsWith(`..${path.sep}`);
}

/** A trusted input file: absolute, present, and not part of the scanned tree. */
async function trustedPath(label: string, candidate: string, targetReal: string): Promise<string> {
  if (!path.isAbsolute(candidate) || candidate.includes('://')) {
    throw new Rejected(`${label} must be an absolute local path: ${candidate}`);
  }
  let real: string;
  try {
    real = await realpath(candidate);
  } catch {
    throw new Rejected(`${label} does not exist: ${candidate}`);
  }
  if (isInside(real, targetReal)) {
    throw new Rejected(`${label} must not come from the scanned tree: ${candidate}`);
  }
  return real;
}

/** How gitleaks writes its report: the redacted JSON report, or a trusted template. */
async function gitleaksReportArgs(template: string | undefined, targetReal: string) {
  if (!template) return ['--redact', '--report-format', 'json'];
  const trusted = await trustedPath('gitleaks report template', template, targetReal);
  return ['--report-format', 'template', '--report-template', trusted];
}

const TRIVY_SEVERITIES = new Set(['UNKNOWN', 'LOW', 'MEDIUM', 'HIGH', 'CRITICAL']);

function checkedExcludes(engine: ScannerEngine, excludes: string[] | undefined): string[] {
  return checkedPatterns(engine, 'exclude', excludes);
}

function checkedPatterns(
  engine: ScannerEngine,
  kind: 'exclude' | 'include',
  patterns: string[] | undefined,
): string[] {
  for (const pattern of patterns ?? []) {
    // A pattern is one argv value; a leading `-` would read as a flag, and a
    // comma would split it into two patterns for Trivy.
    if (
      !pattern ||
      pattern.startsWith('-') ||
      /[\0\r\n]/.test(pattern) ||
      (engine === 'trivy' && pattern.includes(','))
    ) {
      throw new Rejected(`${engine} ${kind} pattern is not allowed: ${JSON.stringify(pattern)}`);
    }
  }
  return patterns ?? [];
}

/** Full argv for one engine. `workDir` is the private per-run dir. */
export async function buildScannerArgs(
  opts: Pick<
    RunScannerOptions,
    | 'engine'
    | 'target'
    | 'rulesPaths'
    | 'excludes'
    | 'includes'
    | 'severities'
    | 'gitleaksConfigPath'
    | 'gitleaksReportTemplate'
  >,
  workDir: string,
  scanTarget: string,
): Promise<string[]> {
  const targetReal = await realpath(opts.target);
  if (opts.includes?.length && opts.engine !== 'opengrep') {
    throw new Rejected(`${opts.engine} does not take include patterns`);
  }
  if (opts.engine === 'zizmor') return zizmorArgs(scanTarget);
  if (opts.engine === 'gitleaks') {
    let cfg: string;
    if (opts.gitleaksConfigPath) {
      cfg = await trustedPath('gitleaks config', opts.gitleaksConfigPath, targetReal);
    } else {
      cfg = path.join(workDir, 'gitleaks.toml');
      await writeFile(cfg, GITLEAKS_DEFAULT_CONFIG, { mode: 0o600 });
    }
    // gitleaks also loads the scan root's .gitleaksignore regardless; the
    // scan tree empties that one.
    const ignoreDir = path.join(workDir, 'gitleaks-ignore');
    await mkdir(ignoreDir, { mode: 0o700 });
    return [
      'dir',
      scanTarget,
      '--config',
      cfg,
      '--gitleaks-ignore-path',
      ignoreDir,
      '--ignore-gitleaks-allow',
      '--max-decode-depth',
      String(GITLEAKS_DECODE_DEPTH),
      '--no-banner',
      ...(await gitleaksReportArgs(opts.gitleaksReportTemplate, targetReal)),
      '--report-path',
      '-',
      '--exit-code',
      '0',
    ];
  }
  if (opts.engine === 'opengrep') {
    const rules = opts.rulesPaths ?? [];
    if (rules.length === 0) throw new Rejected('opengrep needs local rule paths');
    const trusted: string[] = [];
    for (const rule of rules) trusted.push(await trustedPath('opengrep rules', rule, targetReal));
    const excludes = checkedExcludes('opengrep', opts.excludes);
    const includes = checkedPatterns('opengrep', 'include', opts.includes);
    return [
      'scan',
      ...trusted.flatMap((r) => ['--config', r]),
      ...includes.map((pattern) => `--include=${pattern}`),
      ...excludes.map((pattern) => `--exclude=${pattern}`),
      '--json',
      '--quiet',
      '--disable-nosem',
      // Experimental flag (pinned engine version) that stops .semgrepignore
      // files from hiding files; the scan tree also empties them.
      '--x-ignore-semgrepignore-files',
      scanTarget,
    ];
  }
  const skipDirs = checkedExcludes('trivy', opts.excludes);
  const severities = opts.severities ?? [];
  for (const sev of severities) {
    if (!TRIVY_SEVERITIES.has(sev)) {
      throw new Rejected(`trivy severity is not allowed: ${JSON.stringify(sev)}`);
    }
  }
  return [
    'config',
    ...trivyOfflineArgs(),
    ...skipDirs.flatMap((pattern) => ['--skip-dirs', pattern]),
    ...(severities.length ? ['--severity', severities.join(',')] : []),
    // Empty values disable loading trivy.yaml and .trivyignore.
    '--config',
    '',
    '--ignorefile',
    '',
    '--misconfig-scanners',
    TRIVY_MISCONFIG_SCANNERS,
    '--format',
    'json',
    '--quiet',
    '--exit-code',
    '0',
    scanTarget,
  ];
}

/**
 * Run one engine over `target` and parse its report. Success with empty or
 * malformed output is a typed failure, never an empty report.
 */
export async function runScanner<T = unknown>(opts: RunScannerOptions): Promise<ScannerResult<T>> {
  const { engine } = opts;
  if (!path.isAbsolute(opts.target)) {
    return { ok: false, reason: 'rejected', message: `${engine} target must be an absolute path` };
  }
  try {
    if (!(await stat(opts.target)).isDirectory()) throw new Error('not a directory');
  } catch {
    return {
      ok: false,
      reason: 'rejected',
      message: `${engine} target is not a directory: ${opts.target}`,
    };
  }

  const timeoutMs = opts.timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  const workDir = await mkdtemp(path.join(os.tmpdir(), `agenthub-${engine}-`));
  try {
    const scanTarget = path.join(workDir, 'tree');
    await mkdir(scanTarget, { mode: 0o700 });
    const prepared = await prepareScanTree(engine, opts.target, scanTarget, {
      timeoutMs,
      signal: opts.signal,
    });
    if (!prepared.ok) {
      return { ok: false, reason: prepared.reason, message: `${engine}: ${prepared.message}` };
    }
    let args: string[];
    try {
      args = await buildScannerArgs(opts, workDir, '.');
    } catch (err) {
      if (err instanceof Rejected) return { ok: false, reason: 'rejected', message: err.message };
      throw err;
    }
    const home = path.join(workDir, 'home');
    await mkdir(home, { mode: 0o700 });
    // Trivy's git and ssh module getters exec `git`; with nothing on PATH they
    // cannot run, whatever source survived the tree rewrite. Its in-process
    // HTTP getters are covered by that rewrite alone.
    let searchPath: string | undefined;
    if (engine === 'trivy') {
      searchPath = path.join(workDir, 'no-bin');
      await mkdir(searchPath, { mode: 0o700 });
    }
    const result = await runTool({
      bin: opts.bin ?? scannerBin(engine),
      args,
      // The engine runs inside its private tree and scans `.`, so reported
      // paths and fingerprints are repo-relative.
      cwd: scanTarget,
      env: { HOME: home, ...(engine === 'opengrep' ? OPENGREP_OFFLINE_ENV : {}) },
      searchPath,
      // One deadline for the whole scan: preparation used part of it.
      timeoutMs: Math.max(1, deadline - Date.now()),
      maxOutputBytes: opts.maxOutputBytes,
      signal: opts.signal,
    });
    if (!result.ok) return result;
    const parsed = parseJsonOutput<T>(result.stdout, engine);
    if (!parsed.ok) return parsed;
    return {
      ok: true,
      json: parsed.value,
      exitCode: result.exitCode,
      stderr: result.stderr,
      skipped: prepared.report.skipped,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, reason: 'failed', message: `${engine} could not be prepared: ${msg}` };
  } finally {
    await removeTree(workDir);
  }
}

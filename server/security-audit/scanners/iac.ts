/**
 * IaC and config scanner: `trivy config` over the exported repo tree.
 * `scanner-exec.ts` runs it offline on the checks bundle baked into the
 * image, in a private mirror of the tree with `trivy.yaml`, `.trivyignore`,
 * inline ignores and remote Terraform module sources neutralized.
 *
 * Coverage is what Trivy's config scanners read: Terraform (HCL and plan
 * JSON), CloudFormation, Azure ARM, Dockerfile, Kubernetes manifests and Helm
 * charts. Trivy has no scanner for docker-compose files or GitHub Actions
 * workflows: `actions.ts` (zizmor) and `compose.ts` (Opengrep with the compose
 * rule pack) cover those under the same category.
 *
 * Fingerprints hash the file, the rule and the Terraform resource address
 * when Trivy names one, else the cause code exactly as Trivy prints it, plus
 * an occurrence index for identical causes, so a finding survives lines
 * moving above it.
 */

import { createHash } from 'crypto';
import { readFile } from 'fs/promises';
import path from 'path';
import { parse as parseYaml } from 'yaml';
import config from '../../config.js';
import type { Severity } from '../types.js';
import type { ScanContext, ScanFindingInput, ScanRunResult, Scanner } from '../scan-types.js';
import { runScanner } from '../scanner-exec.js';
import { toolVersion, type ToolFailureReason } from '../tool-runner.js';
import { SOC2_CHANGE_MANAGEMENT } from './sast.js';

export { SOC2_CHANGE_MANAGEMENT };

/**
 * Lowest severity persisted. Trivy is asked for this level and up, and the
 * mapping drops anything below it too.
 */
export const IAC_SEVERITY_FLOOR: Severity = 'high';

const SEVERITY_RANK: Record<Severity, number> = {
  unknown: 0,
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
};

/** Trivy `--severity` values at or above {@link IAC_SEVERITY_FLOOR}. */
export function trivySeveritiesFrom(floor: Severity): string[] {
  return (['low', 'medium', 'high', 'critical'] as const)
    .filter((s) => SEVERITY_RANK[s] >= SEVERITY_RANK[floor])
    .map((s) => s.toUpperCase());
}

/**
 * Directories Trivy skips: dependencies, build output, fixtures and test
 * data. Globs are matched against paths relative to the scan root.
 */
export const IAC_SKIP_DIRS: readonly string[] = [
  '**/node_modules',
  '**/vendor',
  '**/dist',
  '**/build',
  '**/.terraform',
  '**/__fixtures__',
  '**/fixtures',
  '**/testdata',
];

const MAX_SNIPPET_CHARS = 300;

/**
 * Compliance specs shipped in the checks bundle, mapping CIS controls to
 * Trivy check ids. Only these provide controls beyond SOC 2; nothing is
 * mapped by hand.
 */
export const IAC_COMPLIANCE_SPECS: ReadonlyArray<{ file: string; prefix: string }> = [
  { file: 'aws-cis-1.4.yaml', prefix: 'CIS-AWS' },
  { file: 'docker-cis-1.6.0.yaml', prefix: 'CIS-DOCKER' },
  { file: 'k8s-cis-1.23.yaml', prefix: 'CIS-K8S' },
];

/** An IaC scan that failed for a reason other than a missing binary. */
export class IacScanError extends Error {
  constructor(
    readonly reason: ToolFailureReason,
    message: string,
  ) {
    super(message);
    this.name = 'IacScanError';
  }
}

interface TrivyCodeLine {
  Number?: number;
  Content?: string;
  IsCause?: boolean;
  Truncated?: boolean;
}

/** The parts of one `Results[].Misconfigurations[]` entry this module reads. */
export interface TrivyMisconfiguration {
  ID?: string;
  /** Older Trivy releases; 0.76 reports the check id in `ID` only. */
  AVDID?: string;
  Title?: string;
  Description?: string;
  Message?: string;
  Resolution?: string;
  Severity?: string;
  PrimaryURL?: string;
  Status?: string;
  CauseMetadata?: {
    Resource?: string;
    Provider?: string;
    Service?: string;
    StartLine?: number;
    EndLine?: number;
    Code?: { Lines?: TrivyCodeLine[] | null };
  };
}

export interface TrivyResult {
  Target?: string;
  Class?: string;
  Type?: string;
  Misconfigurations?: TrivyMisconfiguration[] | null;
}

export interface TrivyReport {
  SchemaVersion?: number;
  Results?: TrivyResult[] | null;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

export function trivySeverity(level: string | undefined): Severity {
  switch (level?.toUpperCase()) {
    case 'CRITICAL':
      return 'critical';
    case 'HIGH':
      return 'high';
    case 'MEDIUM':
      return 'medium';
    case 'LOW':
      return 'low';
    default:
      return 'unknown';
  }
}

/**
 * Trivy runs in the tree and scans `.`, so targets are repo-relative. A
 * target that is absolute or climbs out would be a path on the host, never
 * a repo file, so the report is refused.
 */
function repoPath(target: string): string {
  const rel = target.replace(/^(\.\/)+/, '');
  if (!rel || rel.startsWith('/') || rel.split('/').includes('..')) {
    throw new IacScanError('failed', 'trivy result target is not a path inside the repo');
  }
  return rel;
}

/** The lines Trivy marks as the cause, as printed (no colour codes). */
function causeLines(m: TrivyMisconfiguration): string[] {
  const lines = m.CauseMetadata?.Code?.Lines;
  if (!Array.isArray(lines)) return [];
  return lines
    .filter((l) => l && l.IsCause && !l.Truncated && typeof l.Content === 'string')
    .map((l) => l.Content!.replace(/\r$/, ''));
}

export function iacFingerprint(
  filePath: string,
  ruleId: string,
  anchor: string,
  occurrence: number,
): string {
  return createHash('sha256')
    .update(`${filePath}\0${ruleId}\0${anchor}\0${occurrence}`)
    .digest('hex');
}

function snippetOf(lines: string[]): string | undefined {
  const text = lines
    .map((l) => l.trim())
    .filter(Boolean)
    .join('\n');
  if (!text) return undefined;
  return text.length > MAX_SNIPPET_CHARS ? `${text.slice(0, MAX_SNIPPET_CHARS)}…` : text;
}

/** Check id (`DS-0002`, `AWS-0104`) to control ids, from the bundle's compliance specs. */
export type ControlMap = ReadonlyMap<string, readonly string[]>;

/** Normalize a check id so `AVD-AWS-0104` and `AWS-0104` meet. */
function checkKey(id: string): string {
  return id.toUpperCase().replace(/^AVD-/, '');
}

const CONTROL_PART = /^[A-Za-z0-9.]+$/;

/** Build a {@link ControlMap} from parsed compliance spec documents. */
export function controlMapFromSpecs(specs: Array<{ prefix: string; doc: unknown }>): ControlMap {
  const map = new Map<string, string[]>();
  for (const { prefix, doc } of specs) {
    const controls = (doc as { spec?: { controls?: unknown } } | null)?.spec?.controls;
    if (!Array.isArray(controls)) continue;
    for (const control of controls as unknown[]) {
      const c = (control ?? {}) as { id?: unknown; checks?: unknown };
      const id = typeof c.id === 'number' ? String(c.id) : str(c.id);
      if (!id || !CONTROL_PART.test(id) || !Array.isArray(c.checks)) continue;
      for (const check of c.checks as unknown[]) {
        const checkId = str((check as { id?: unknown } | null)?.id);
        if (!checkId) continue;
        const key = checkKey(checkId);
        const list = map.get(key) ?? [];
        const controlId = `${prefix}-${id}`;
        if (!list.includes(controlId)) list.push(controlId);
        map.set(key, list);
      }
    }
  }
  return map;
}

/**
 * Read the compliance specs from Trivy's cache dir. A missing or unreadable
 * spec only means fewer controls, never a failed scan.
 */
export async function loadControlMap(cacheDir: string): Promise<ControlMap> {
  const dir = path.join(cacheDir, 'policy', 'content', 'specs', 'compliance');
  const specs: Array<{ prefix: string; doc: unknown }> = [];
  for (const { file, prefix } of IAC_COMPLIANCE_SPECS) {
    try {
      specs.push({ prefix, doc: parseYaml(await readFile(path.join(dir, file), 'utf8')) });
    } catch {
      // Spec not in this bundle.
    }
  }
  return controlMapFromSpecs(specs);
}

function controlsFor(ruleId: string, map: ControlMap): string[] {
  return [...(map.get(checkKey(ruleId)) ?? []), SOC2_CHANGE_MANAGEMENT];
}

interface Mapped {
  finding: Omit<ScanFindingInput, 'fingerprint'> & { filePath: string };
  anchor: string;
}

/**
 * Map a `trivy config --format json` report to findings: failed checks at or
 * above `floor` only. A report with no `Results` (no IaC files in the repo)
 * is a clean scan.
 */
export function mapTrivyReport(
  report: unknown,
  controlMap: ControlMap = new Map(),
  floor: Severity = IAC_SEVERITY_FLOOR,
): ScanFindingInput[] {
  if (!report || typeof report !== 'object' || Array.isArray(report)) {
    throw new IacScanError('failed', 'trivy report is not a JSON object');
  }
  const results = (report as TrivyReport).Results;
  if (results === undefined || results === null) return [];
  if (!Array.isArray(results)) {
    throw new IacScanError('failed', 'trivy report Results is not a list');
  }

  const mapped: Mapped[] = [];
  for (const raw of results as unknown[]) {
    if (!raw || typeof raw !== 'object') {
      throw new IacScanError('failed', 'trivy report has a result that is not an object');
    }
    const result = raw as TrivyResult;
    const misconfigs = result.Misconfigurations;
    if (misconfigs === undefined || misconfigs === null) continue;
    if (!Array.isArray(misconfigs)) {
      throw new IacScanError('failed', 'trivy result Misconfigurations is not a list');
    }
    if (misconfigs.length === 0) continue;
    const target = str(result.Target);
    if (!target) throw new IacScanError('failed', 'trivy result has no target');
    const filePath = repoPath(target);

    for (const m of misconfigs as unknown[]) {
      if (!m || typeof m !== 'object') {
        throw new IacScanError('failed', 'trivy misconfiguration is not an object');
      }
      const mis = m as TrivyMisconfiguration;
      if (mis.Status !== 'FAIL') continue;
      const severity = trivySeverity(mis.Severity);
      if (SEVERITY_RANK[severity] < SEVERITY_RANK[floor]) continue;
      const ruleId = str(mis.AVDID) ?? str(mis.ID);
      if (!ruleId) throw new IacScanError('failed', 'trivy misconfiguration has no check id');

      const cause = mis.CauseMetadata ?? {};
      const start =
        typeof cause.StartLine === 'number' && cause.StartLine > 0 ? cause.StartLine : undefined;
      const end =
        start !== undefined && typeof cause.EndLine === 'number' && cause.EndLine > start
          ? cause.EndLine
          : undefined;
      const resource = str(cause.Resource);
      const lines = causeLines(mis);
      const snippet = snippetOf(lines);

      const message = str(mis.Message);
      const about = str(mis.Description);
      const fix = str(mis.Resolution);
      const url = str(mis.PrimaryURL);
      const where = start === undefined ? '' : end ? `(lines ${start}-${end})` : `(line ${start})`;
      const description = [
        message,
        about && about !== message ? about : '',
        where,
        fix ? `Fix: ${fix}` : '',
        url ? `See ${url}` : '',
      ]
        .filter(Boolean)
        .join(' ');

      mapped.push({
        finding: {
          ruleId,
          severity,
          title: `${str(mis.Title)?.replace(/\.$/, '') ?? `Trivy check ${ruleId}`} in ${filePath}`,
          description: description || `trivy check ${ruleId} failed`,
          filePath,
          ...(start !== undefined ? { line: start } : {}),
          ...(resource ? { resource } : {}),
          controls: controlsFor(ruleId, controlMap),
          ...(snippet ? { snippet } : {}),
        },
        anchor: resource ? `resource:${resource}` : `code:${lines.join('\n')}`,
      });
    }
  }

  // Identical anchors in one file (two equal RUN lines) are told apart by order.
  mapped.sort(
    (a, b) =>
      a.finding.filePath.localeCompare(b.finding.filePath) ||
      (a.finding.line ?? 0) - (b.finding.line ?? 0),
  );
  const seen = new Map<string, number>();
  const byFingerprint = new Map<string, ScanFindingInput>();
  for (const m of mapped) {
    const { filePath, ruleId } = m.finding;
    const identity = JSON.stringify([filePath, ruleId, m.anchor]);
    const occurrence = seen.get(identity) ?? 0;
    seen.set(identity, occurrence + 1);
    const fingerprint = iacFingerprint(filePath, ruleId, m.anchor, occurrence);
    byFingerprint.set(fingerprint, { ...m.finding, fingerprint });
  }
  return [...byFingerprint.values()].sort(
    (a, b) =>
      (a.filePath ?? '').localeCompare(b.filePath ?? '') ||
      (a.line ?? 0) - (b.line ?? 0) ||
      a.ruleId.localeCompare(b.ruleId),
  );
}

export interface IacScannerOptions {
  /** Binary override; defaults to `config.trivyBin`. */
  bin?: string;
  /** Cache dir holding the checks bundle; defaults to `config.trivyCacheDir`. */
  cacheDir?: string;
  timeoutMs?: number;
}

export function createIacScanner(opts: IacScannerOptions = {}): Scanner {
  return {
    category: 'iac',
    scanner: 'trivy',
    async run(ctx: ScanContext): Promise<ScanRunResult> {
      const workdir = ctx.workdir;
      if (!workdir) return { findings: [], unavailable: 'no repo export to scan' };
      const bin = opts.bin ?? config.trivyBin;
      const result = await runScanner<unknown>({
        engine: 'trivy',
        bin,
        target: workdir,
        excludes: [...IAC_SKIP_DIRS],
        severities: trivySeveritiesFrom(IAC_SEVERITY_FLOOR),
        timeoutMs: opts.timeoutMs,
        signal: ctx.signal,
      });
      if (!result.ok) {
        if (result.reason === 'unavailable') {
          return { findings: [], unavailable: 'trivy not installed' };
        }
        throw new IacScanError(result.reason, result.message);
      }
      const controlMap = await loadControlMap(opts.cacheDir ?? config.trivyCacheDir);
      const findings = mapTrivyReport(result.json, controlMap);
      // Archives and oversized files never reached Trivy: no evidence either way.
      const incomplete = [...new Set(result.skipped.map((s) => s.path))].sort();
      const version = await toolVersion(bin, ['--version']);
      return {
        findings,
        ...(incomplete.length ? { incompletePaths: incomplete } : {}),
        ...(version ? { toolVersion: version } : {}),
      };
    },
  };
}

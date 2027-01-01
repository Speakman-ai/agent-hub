/**
 * Contract for the non-dependency security scanners (secrets, code, IaC,
 * cloud). Each scanner wraps one engine and returns normalised findings; the
 * scan findings store persists them, de-dupes by fingerprint and sweeps
 * findings a successful run no longer reports. Dependency findings keep their
 * own OSV pipeline in `types.ts` / `findings-store.ts`.
 */

import type { Project } from '../types.js';
import type { Severity } from './types.js';
import type { SecretsAllowlistConfig } from '../../shared/utils/secretsAllowlist.js';

/** `live_site` exists only on a project created with the self-running option. */
export type ScanCategory = 'secret' | 'code' | 'iac' | 'cloud' | 'live_site';

export const SCAN_CATEGORIES: readonly ScanCategory[] = [
  'secret',
  'code',
  'iac',
  'cloud',
  'live_site',
];

/**
 * Every category a full scan covers: the OSV dependency audit plus the
 * scanner categories. Runs of all of them land in `security_scan_runs`.
 */
export type SecurityRunCategory = 'dependency' | ScanCategory;

export const SECURITY_RUN_CATEGORIES: readonly SecurityRunCategory[] = [
  'dependency',
  ...SCAN_CATEGORIES,
];

/** The categories this project can be scanned for, whether they are on or not. */
export const securityCategoriesOf = (
  project: Pick<Project, 'autonomy'>,
): readonly SecurityRunCategory[] =>
  project.autonomy
    ? SECURITY_RUN_CATEGORIES
    : SECURITY_RUN_CATEGORIES.filter((c) => c !== 'live_site');

/** One finding as a scanner reports it, before persistence. */
export interface ScanFindingInput {
  /** Engine rule id, e.g. `aws-access-token` or `s3-bucket-public-read`. */
  ruleId: string;
  severity: Severity;
  title: string;
  description: string;
  /** Repo-relative path for repo scanners; absent for cloud findings. */
  filePath?: string;
  line?: number;
  /** Cloud resource (ARN, or `region/resource-id`) for cloud findings. */
  resource?: string;
  /**
   * Stable identity of this finding across runs within one scanner + rule.
   * Must not depend on line numbers alone (a finding should survive an edit
   * above it) and must never contain a raw secret.
   */
  fingerprint: string;
  /**
   * What part of the target this finding came from (cloud: `<account>/<region>`
   * or `<account>/global`). Paired with {@link ScanRunResult.coveredScopes}.
   */
  scope?: string;
  /** Mapped control ids, e.g. `CIS-AWS-2.1.1`, `SOC2-CC6.1`. */
  controls: string[];
  /**
   * Matched text for context. For `secret` findings the store masks it to a
   * short prefix regardless of what the scanner sent.
   */
  snippet?: string;
  /**
   * Set when a project allowlist entry matches: the dismiss reason. The store
   * records the finding as dismissed by the allowlist (never as fixed) and
   * reopens it once no entry matches.
   */
  suppressedBy?: string;
}

export interface ScanContext {
  projectId: string;
  /** Commit or ref the repo export was taken at (`cloud` scans pass a label). */
  ref: string;
  /** Exported repo tree. Absent for cloud scans. */
  workdir?: string;
  signal?: AbortSignal;
  /** The project's secrets allowlist (`securityScan.secretsAllowlist`). */
  secretsAllowlist?: SecretsAllowlistConfig;
}

export interface ScanRunResult {
  findings: ScanFindingInput[];
  toolVersion?: string;
  /**
   * Set when the engine cannot run here (binary missing, no AWS profile). The
   * run is recorded as `unavailable` and no existing finding is cleared.
   */
  unavailable?: string;
  /**
   * Repo-relative files the engine read only partly or not at all on this
   * run (a parse error, a per-file timeout). Their absence of findings proves
   * nothing, so the fixed sweep leaves open findings in them alone.
   */
  incompletePaths?: string[];
  /**
   * Rules the engine could not evaluate on this run (a cloud check denied by
   * IAM, a throttled call). Their absence of findings proves nothing, so the
   * fixed sweep leaves open findings of these rules alone.
   */
  notEvaluated?: ScanNotEvaluated[];
  /**
   * The scopes this run inspected, for scanners whose target can change
   * between runs (cloud: the account and scope regions). When set, the fixed
   * sweep only closes open findings whose scope is listed; a finding in a
   * region no longer scanned, or another account, stays as it was.
   */
  coveredScopes?: string[];
}

/** One rule a run skipped, and why (e.g. `access denied: iam:GetCredentialReport`). */
export interface ScanNotEvaluated {
  ruleId: string;
  reason: string;
}

export interface Scanner {
  category: ScanCategory;
  /** Engine name, e.g. `gitleaks`, `opengrep`, `trivy`, `aws`. */
  scanner: string;
  run(ctx: ScanContext): Promise<ScanRunResult>;
}

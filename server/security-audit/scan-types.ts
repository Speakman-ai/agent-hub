/**
 * Contract for the non-dependency security scanners (secrets, code, IaC,
 * cloud). Each scanner wraps one engine and returns normalised findings; the
 * scan findings store persists them, de-dupes by fingerprint and sweeps
 * findings a successful run no longer reports. Dependency findings keep their
 * own OSV pipeline in `types.ts` / `findings-store.ts`.
 */

import type { Severity } from './types.js';

export type ScanCategory = 'secret' | 'code' | 'iac' | 'cloud';

export const SCAN_CATEGORIES: readonly ScanCategory[] = ['secret', 'code', 'iac', 'cloud'];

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
  /** Mapped control ids, e.g. `CIS-AWS-2.1.1`, `SOC2-CC6.1`. */
  controls: string[];
  /**
   * Matched text for context. For `secret` findings the store masks it to a
   * short prefix regardless of what the scanner sent.
   */
  snippet?: string;
}

export interface ScanContext {
  projectId: string;
  /** Commit or ref the repo export was taken at (`cloud` scans pass a label). */
  ref: string;
  /** Exported repo tree. Absent for cloud scans. */
  workdir?: string;
  signal?: AbortSignal;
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
}

export interface Scanner {
  category: ScanCategory;
  /** Engine name, e.g. `gitleaks`, `opengrep`, `trivy`, `aws`. */
  scanner: string;
  run(ctx: ScanContext): Promise<ScanRunResult>;
}

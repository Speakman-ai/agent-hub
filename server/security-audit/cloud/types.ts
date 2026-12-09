/**
 * Shared shapes for the AWS posture checks.
 *
 * A check is one rule: one id, one severity, one set of controls. Checks that
 * read the same data (the IAM credential report, the RDS instance list) share
 * it through {@link CloudCheckContext.memo}, so splitting a service into
 * several rules does not multiply API calls.
 *
 * Every AWS call goes through {@link CloudCheckContext.call}, which tags a
 * failure with the IAM action that was being exercised. That is how a denied
 * call becomes "not evaluated: access denied: iam:GetCredentialReport" for the
 * rule instead of a failed scan or, worse, a clean result.
 */

import { createHash } from 'crypto';
import type { CloudTrailClient } from '@aws-sdk/client-cloudtrail';
import type { EC2Client } from '@aws-sdk/client-ec2';
import type { GuardDutyClient } from '@aws-sdk/client-guardduty';
import type { IAMClient } from '@aws-sdk/client-iam';
import type { KMSClient } from '@aws-sdk/client-kms';
import type { RDSClient } from '@aws-sdk/client-rds';
import type { S3Client } from '@aws-sdk/client-s3';
import type { S3ControlClient } from '@aws-sdk/client-s3-control';
import type { ScanFindingInput } from '../scan-types.js';
import type { Severity } from '../types.js';

/** Clients for one profile. Regional getters take the region to sign for. */
export interface CloudClients {
  iam(): IAMClient;
  s3Control(): S3ControlClient;
  s3(region: string): S3Client;
  ec2(region: string): EC2Client;
  rds(region: string): RDSClient;
  cloudTrail(region: string): CloudTrailClient;
  guardDuty(region: string): GuardDutyClient;
  kms(region: string): KMSClient;
}

export interface CloudCheckContext {
  accountId: string;
  /** ARN partition of the account (`aws`, `aws-us-gov`, `aws-cn`). */
  partition: string;
  /** Scope regions the regional checks iterate, deduped and sorted. */
  regions: readonly string[];
  /** Region for account-level calls (IAM, S3 Control, CloudTrail lookups). */
  homeRegion: string;
  clients: CloudClients;
  signal?: AbortSignal;
  /** Run `fn` once per key per scan; later callers share the promise. */
  memo<T>(key: string, fn: () => Promise<T>): Promise<T>;
  /** Run one AWS call, tagging a failure with the IAM action it needed. */
  call<T>(action: string, fn: () => Promise<T>): Promise<T>;
  /** Wait between polls (credential report generation). Injected for tests. */
  sleep(ms: number): Promise<void>;
  now: number;
}

/** What one check reports, before the scanner adds ids and fingerprints. */
export interface CheckFinding {
  /**
   * Region the finding was observed in, or null for an account-wide one
   * (IAM, S3, CloudTrail). Required so every call site decides: it sets the
   * finding's sweep scope, and only scopes a run covered may be swept.
   */
  region: string | null;
  /** ARN, or `<account>/<region>` for a regional account setting. */
  resource: string;
  title: string;
  description: string;
  /** Overrides the check's default severity (e.g. 'unused' vs 'old' keys). */
  severity?: Severity;
  /** Overrides the check's default controls for this finding. */
  controls?: string[];
}

/** Collects one check's findings and the calls it could not make. */
export interface CheckReporter {
  finding(f: CheckFinding): void;
  /** Record a failure in one region; the rest of the regions still run. */
  problem(err: unknown, region?: string): void;
}

export interface CloudCheck {
  /** Rule id, e.g. `aws.s3.bucket-public`. Also the finding's ruleId. */
  id: string;
  title: string;
  severity: Severity;
  /**
   * Default control ids, `CIS-AWS-<v3.0 id>` and `SOC2-<TSC id>`. Every check
   * has a SOC 2 id; a CIS id unless {@link cisNotApplicable} says why not.
   */
  controls: string[];
  /**
   * Set when no CIS AWS Foundations v3.0 requirement covers this check, with
   * the reason. Never paired with a CIS id, and no placeholder id is stored.
   */
  cisNotApplicable?: string;
  /** Every IAM action `run` may call. Listed under the `security` capability. */
  requiredActions: string[];
  run(ctx: CloudCheckContext, report: CheckReporter): Promise<void>;
}

/** A failed AWS call, with the IAM action it was exercising. */
export class CloudCallError extends Error {
  constructor(
    readonly action: string,
    readonly cause: unknown,
  ) {
    super(`${action}: ${errorName(cause)}`);
    this.name = 'CloudCallError';
  }
}

/**
 * A check stopped at {@link MAX_ITEMS_PER_REGION}. Reported as a problem so
 * the rule is not evaluated: resources past the cap were never looked at, and
 * their open findings must not be swept as fixed.
 */
export class CloudTruncatedError extends Error {
  constructor(readonly what: string) {
    super(`inspected only the first ${MAX_ITEMS_PER_REGION} ${what}`);
    this.name = 'CloudTruncatedError';
  }
}

/** Error names AWS services use for a missing IAM grant. */
const PERMISSION_ERROR_NAMES = new Set([
  'AccessDenied',
  'AccessDeniedException',
  'UnauthorizedOperation',
  'UnauthorizedAccess',
  'AuthorizationError',
  'AuthorizationErrorException',
  'Forbidden',
]);

/**
 * Error names for a region the account has not opted into (or that the
 * credentials are not valid in). Not a permission problem, but the region's
 * absence of findings proves nothing either.
 */
const REGION_ERROR_NAMES = new Set([
  'AuthFailure',
  'OptInRequired',
  'UnrecognizedClientException',
  'InvalidClientTokenId',
]);

export function errorName(err: unknown): string {
  if (err && typeof err === 'object') {
    const e = err as { name?: unknown; Code?: unknown; code?: unknown };
    for (const v of [e.name, e.Code, e.code]) {
      if (typeof v === 'string' && v && v !== 'Error') return v;
    }
  }
  return 'UnknownError';
}

export function isPermissionError(err: unknown): boolean {
  return PERMISSION_ERROR_NAMES.has(errorName(err));
}

export function isNamedError(err: unknown, ...names: string[]): boolean {
  return names.includes(errorName(err));
}

/** One-line reason for a not-evaluated rule. Never carries AWS response text. */
export function problemReason(err: unknown, region?: string): string {
  const where = region ? ` in ${region}` : '';
  if (err instanceof CloudTruncatedError) return `partial: ${err.message}${where}`;
  if (err instanceof CloudCallError) {
    if (isPermissionError(err.cause)) return `access denied: ${err.action}${where}`;
    if (REGION_ERROR_NAMES.has(errorName(err.cause))) {
      return `region not available: ${err.action}${where} (${errorName(err.cause)})`;
    }
    return `error: ${err.action}${where} (${errorName(err.cause)})`;
  }
  return `error${where} (${errorName(err)})`;
}

/**
 * Stable identity of a cloud finding: the account, the rule and the resource.
 * The account is part of it so two projects pointed at different accounts can
 * never share a row through a resource name that repeats (a default VPC id).
 */
export function cloudFingerprint(accountId: string, ruleId: string, resource: string): string {
  return createHash('sha256').update(`${accountId}\u0000${ruleId}\u0000${resource}`).digest('hex');
}

/** Sweep scope of a cloud finding: `<account>/<region>` or `<account>/global`. */
export function cloudScope(accountId: string, region: string | null): string {
  return `${accountId}/${region ?? 'global'}`;
}

export function toFindingInput(
  check: CloudCheck,
  accountId: string,
  f: CheckFinding,
): ScanFindingInput {
  return {
    ruleId: check.id,
    severity: f.severity ?? check.severity,
    title: f.title,
    description: f.description,
    resource: f.resource,
    scope: cloudScope(accountId, f.region),
    fingerprint: cloudFingerprint(accountId, check.id, f.resource),
    controls: f.controls ?? check.controls,
  };
}

/** Resource label for a per-region account setting (EBS default encryption). */
export function regionResource(ctx: CloudCheckContext, region: string): string {
  return `${ctx.accountId}/${region}`;
}

export function arn(
  ctx: CloudCheckContext,
  service: string,
  region: string,
  resource: string,
): string {
  return `arn:${ctx.partition}:${service}:${region}:${ctx.accountId}:${resource}`;
}

/** Map with at most `limit` calls in flight. Order of results matches input. */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return out;
}

/** Regions a regional check visits concurrently. Keeps API rate modest. */
export const REGION_CONCURRENCY = 4;

/**
 * Run `fn` for every scope region. A region that fails is reported as a
 * problem and the other regions still run, so one opted-out region does not
 * hide findings everywhere else.
 */
export async function forEachRegion(
  ctx: CloudCheckContext,
  report: CheckReporter,
  fn: (region: string) => Promise<void>,
): Promise<void> {
  await mapLimit(ctx.regions, REGION_CONCURRENCY, async (region) => {
    if (ctx.signal?.aborted) return;
    try {
      await fn(region);
    } catch (err) {
      report.problem(err, region);
    }
  });
}

/** Per-region cap on resources a check inspects one by one (buckets, keys, snapshots). */
export const MAX_ITEMS_PER_REGION = 200;

export const DAY_MS = 24 * 60 * 60 * 1000;

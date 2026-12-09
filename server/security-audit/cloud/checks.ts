/** Every AWS posture check the cloud scanner runs, in report order. */

import { EC2_CHECKS } from './ec2-checks.js';
import { IAM_CHECKS } from './iam-checks.js';
import { KMS_CHECKS } from './kms-checks.js';
import { LOGGING_CHECKS } from './logging-checks.js';
import { RDS_CHECKS } from './rds-checks.js';
import { S3_CHECKS } from './s3-checks.js';
import type { CloudCheck } from './types.js';

export const CLOUD_CHECKS: readonly CloudCheck[] = [
  ...IAM_CHECKS,
  ...S3_CHECKS,
  ...EC2_CHECKS,
  ...LOGGING_CHECKS,
  ...RDS_CHECKS,
  ...KMS_CHECKS,
];

/**
 * Calls the scanner makes before any check runs. `sts:GetCallerIdentity`
 * resolves the account id the S3 Control reads and the fingerprints need.
 * Listed under the manifest's `security` capability like every other call
 * (AWS needs no grant for it, which its `why` says).
 */
export const CLOUD_SCANNER_BOOTSTRAP_ACTIONS: readonly string[] = ['sts:GetCallerIdentity'];

/** Every IAM action any check may call, deduped, in check order. */
export function cloudCheckActions(): string[] {
  return [...new Set(CLOUD_CHECKS.flatMap((c) => c.requiredActions))];
}

/** Every IAM action a cloud scan may call: bootstrap calls plus every check's. */
export function cloudScannerActions(): string[] {
  return [...new Set([...CLOUD_SCANNER_BOOTSTRAP_ACTIONS, ...cloudCheckActions()])];
}

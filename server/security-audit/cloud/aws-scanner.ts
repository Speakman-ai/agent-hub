/**
 * AWS cloud posture scanner (category `cloud`, scanner `aws`).
 *
 * Runs the curated checks in this folder against the project's infra
 * monitoring profile. There is no credential path of its own: every client
 * comes from `server/infra/aws-clients.ts`, and the regions are the project's
 * enabled infra scope regions for that profile (the profile's own region when
 * no scope names one). Account-level services (IAM, S3 Control) are queried
 * once per run.
 *
 * A check whose calls fail (AccessDenied, an opted-out region, throttling the
 * SDK's retries did not absorb) never fails the scan. It is returned in
 * `notEvaluated` with the action that failed, findings it did see are still
 * reported, and the store leaves that rule's open findings alone.
 */

import { GetCallerIdentityCommand } from '@aws-sdk/client-sts';
import {
  getProjectCloudTrailClient,
  getProjectEc2Client,
  getProjectGuardDutyClient,
  getProjectIamClient,
  getProjectKmsClient,
  getProjectRdsClient,
  getProjectS3Client,
  getProjectS3ControlClient,
  getProjectStsClient,
  requireProjectMonitoringProfile,
} from '../../infra/aws-clients.js';
import {
  MonitoringProfileRequiredError,
  getProjectAwsProfileRegion,
} from '../../infra/aws-credentials.js';
import { listInfraScopes } from '../../infra/infra-scope-store.js';
import { ProjectAwsProfileValidationError } from '../../project-aws-profiles.js';
import type {
  ScanContext,
  ScanFindingInput,
  ScanNotEvaluated,
  ScanRunResult,
  Scanner,
} from '../scan-types.js';
import { CLOUD_CHECKS } from './checks.js';
import {
  CloudCallError,
  cloudScope,
  mapLimit,
  problemReason,
  toFindingInput,
  type CheckFinding,
  type CloudCheck,
  type CloudCheckContext,
  type CloudClients,
} from './types.js';

export const NO_AWS_PROFILE_MESSAGE = 'no AWS profile; connect AWS in Infrastructure';

/** Checks running at once. Each one also fans out over regions. */
const CHECK_CONCURRENCY = 3;
/** Longest not-evaluated reason kept, so one check cannot flood the run row. */
const MAX_REASON_LENGTH = 400;

export interface AwsScannerDeps {
  resolveProfile(projectId: string): string;
  scopeRegions(projectId: string, profileName: string): string[];
  profileRegion(projectId: string, profileName: string): string;
  identity(
    projectId: string,
    profileName: string,
    region: string,
  ): Promise<{ accountId: string; partition: string }>;
  clients(projectId: string, profileName: string, homeRegion: string): CloudClients;
  checks: readonly CloudCheck[];
  sleep(ms: number): Promise<void>;
  now(): number;
}

/** Enabled scope regions for the profile, deduped and sorted. */
export function scopeRegionsFor(projectId: string, profileName: string): string[] {
  const regions = listInfraScopes(projectId, 0)
    .filter((s) => s.enabled && s.profileName === profileName)
    .map((s) => s.region);
  return [...new Set(regions)].sort();
}

// Imported functions are read at call time, not when this module loads, so
// importing the scanner never touches the AWS client module's exports (a test
// that mocks that module partially can still import anything that reaches here).
const defaultDeps: AwsScannerDeps = {
  resolveProfile: (projectId) => requireProjectMonitoringProfile(projectId),
  scopeRegions: (projectId, profileName) => scopeRegionsFor(projectId, profileName),
  profileRegion: (projectId, profileName) => getProjectAwsProfileRegion(projectId, profileName),
  async identity(projectId, profileName, region) {
    // The one call outside the checks; see CLOUD_SCANNER_BOOTSTRAP_ACTIONS.
    const out = await getProjectStsClient(projectId, { profileName, region }).send(
      new GetCallerIdentityCommand({}),
    );
    if (!out.Account) throw new Error('GetCallerIdentity returned no account id');
    return { accountId: out.Account, partition: out.Arn?.split(':')[1] || 'aws' };
  },
  clients(projectId, profileName, homeRegion) {
    const opts = (region: string) => ({ profileName, region });
    return {
      iam: () => getProjectIamClient(projectId, opts(homeRegion)),
      s3Control: () => getProjectS3ControlClient(projectId, opts(homeRegion)),
      s3: (region) => getProjectS3Client(projectId, opts(region)),
      ec2: (region) => getProjectEc2Client(projectId, opts(region)),
      rds: (region) => getProjectRdsClient(projectId, opts(region)),
      cloudTrail: (region) => getProjectCloudTrailClient(projectId, opts(region)),
      guardDuty: (region) => getProjectGuardDutyClient(projectId, opts(region)),
      kms: (region) => getProjectKmsClient(projectId, opts(region)),
    };
  },
  checks: CLOUD_CHECKS,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
};

function unavailableReason(err: unknown): string | null {
  if (err instanceof MonitoringProfileRequiredError) {
    return err.reason === 'interactive_sso'
      ? 'the AWS monitoring profile is an SSO profile, which cannot run unattended; designate a static or assume-role profile in Infrastructure'
      : NO_AWS_PROFILE_MESSAGE;
  }
  if (err instanceof ProjectAwsProfileValidationError) return NO_AWS_PROFILE_MESSAGE;
  return null;
}

export function createAwsCloudScanner(overrides: Partial<AwsScannerDeps> = {}): Scanner {
  const deps: AwsScannerDeps = { ...defaultDeps, ...overrides };
  return {
    category: 'cloud',
    scanner: 'aws',
    async run(scan: ScanContext): Promise<ScanRunResult> {
      let profileName: string;
      try {
        profileName = deps.resolveProfile(scan.projectId);
      } catch (err) {
        const reason = unavailableReason(err);
        if (reason) return { findings: [], unavailable: reason };
        throw err;
      }
      const homeRegion = deps.profileRegion(scan.projectId, profileName);
      const scoped = deps.scopeRegions(scan.projectId, profileName);
      const regions = scoped.length > 0 ? scoped : [homeRegion];
      // A credential failure here means every check would fail the same way:
      // let it throw so the run is recorded as failed and nothing is swept.
      const { accountId, partition } = await deps.identity(scan.projectId, profileName, homeRegion);

      const memo = new Map<string, Promise<unknown>>();
      const ctx: CloudCheckContext = {
        accountId,
        partition,
        regions,
        homeRegion,
        clients: deps.clients(scan.projectId, profileName, homeRegion),
        signal: scan.signal,
        now: deps.now(),
        sleep: deps.sleep,
        memo<T>(key: string, fn: () => Promise<T>): Promise<T> {
          let p = memo.get(key) as Promise<T> | undefined;
          if (!p) {
            p = fn();
            memo.set(key, p);
          }
          return p;
        },
        async call<T>(action: string, fn: () => Promise<T>): Promise<T> {
          try {
            return await fn();
          } catch (err) {
            if (err instanceof CloudCallError) throw err;
            throw new CloudCallError(action, err);
          }
        },
      };

      const findings = new Map<string, ScanFindingInput>();
      const notEvaluated: ScanNotEvaluated[] = [];
      await mapLimit(deps.checks, CHECK_CONCURRENCY, async (check) => {
        if (scan.signal?.aborted) {
          notEvaluated.push({ ruleId: check.id, reason: 'scan cancelled' });
          return;
        }
        const reasons: string[] = [];
        const report = {
          finding(f: CheckFinding) {
            const input = toFindingInput(check, accountId, f);
            findings.set(input.fingerprint, input);
          },
          problem(err: unknown, region?: string) {
            reasons.push(problemReason(err, region));
          },
        };
        try {
          await check.run(ctx, report);
        } catch (err) {
          report.problem(err);
        }
        if (reasons.length > 0) {
          const reason = [...new Set(reasons)].join('; ');
          notEvaluated.push({
            ruleId: check.id,
            reason:
              reason.length > MAX_REASON_LENGTH
                ? `${reason.slice(0, MAX_REASON_LENGTH)}...`
                : reason,
          });
        }
      });
      if (scan.signal?.aborted) throw new Error('cloud scan cancelled');

      const ruleOrder = new Map(deps.checks.map((c, i) => [c.id, i]));
      notEvaluated.sort((a, b) => (ruleOrder.get(a.ruleId) ?? 0) - (ruleOrder.get(b.ruleId) ?? 0));
      return {
        findings: [...findings.values()],
        ...(notEvaluated.length > 0 ? { notEvaluated } : {}),
        // Only this account's account-wide scope and the regions visited were
        // inspected; findings anywhere else must survive the fixed sweep.
        coveredScopes: [
          cloudScope(accountId, null),
          ...regions.map((r) => cloudScope(accountId, r)),
        ],
      };
    },
  };
}

/** The scanner with the real AWS client seam. */
export const awsCloudScanner: Scanner = createAwsCloudScanner();

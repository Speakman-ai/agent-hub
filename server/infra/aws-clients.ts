/**
 * Per-project AWS SDK clients for infrastructure monitoring.
 *
 * This is the seam every infra collector goes through, and the reason
 * `aws-credentials.ts` exists: a client built here carries a credential
 * provider scoped to one project profile, so no collector can accidentally
 * read (and bill) an account other than the one the operator designated.
 * Nothing here spawns the `aws` CLI.
 *
 * Two things are cached, for different reasons:
 *
 *   - **Credentials**, in `aws-credentials.ts`, so a tick that opens many
 *     clients performs one STS round trip rather than one per client.
 *   - **Clients**, here, so the SDK's connection pool is reused across ticks.
 *     A `CloudWatchClient` holds sockets; constructing one per call would
 *     re-handshake TLS on every metric read. Keyed by
 *     `(project, profile, region, use)` — see {@link clientKey} for why `use`
 *     is load-bearing rather than incidental.
 *
 * The client cache holds the credential *facade*, not resolved credentials, so
 * an invalidation in the credential layer is observed by clients that were
 * built before it. `invalidateProjectAwsAccess()` still tears clients down as
 * well, because a profile edit can change the region a client was pinned to,
 * and a region is baked into the client at construction.
 */

import { CloudTrailClient } from '@aws-sdk/client-cloudtrail';
import { CloudWatchClient, DescribeAlarmsCommand } from '@aws-sdk/client-cloudwatch';
import { CostExplorerClient } from '@aws-sdk/client-cost-explorer';
import { EC2Client } from '@aws-sdk/client-ec2';
import { ECSClient } from '@aws-sdk/client-ecs';
import { ElasticLoadBalancingV2Client } from '@aws-sdk/client-elastic-load-balancing-v2';
import { GuardDutyClient } from '@aws-sdk/client-guardduty';
import { IAMClient } from '@aws-sdk/client-iam';
import { KMSClient } from '@aws-sdk/client-kms';
import { LambdaClient } from '@aws-sdk/client-lambda';
import { RDSClient } from '@aws-sdk/client-rds';
import { S3Client } from '@aws-sdk/client-s3';
import { S3ControlClient } from '@aws-sdk/client-s3-control';
import { ServiceQuotasClient } from '@aws-sdk/client-service-quotas';
import { STSClient } from '@aws-sdk/client-sts';
import { findProject } from '../project-model.js';
import { getProjectAwsMonitoringProfile, getProjectAwsSsoProfiles } from '../project-aws-spawn.js';
import {
  resolveProjectAwsMonitoringProfile,
  isProjectAwsSsoProfile,
  ProjectAwsProfileValidationError,
} from '../project-aws-profiles.js';
import {
  resolveProjectAwsCredentials,
  invalidateProjectAwsCredentials,
  getProjectAwsProfileRegion,
  MonitoringProfileRequiredError,
  type AwsCredentialUse,
  type MonitoringProfileProblem,
} from './aws-credentials.js';

export interface ProjectAwsClientOpts {
  /** Defaults to the project's designated monitoring profile. */
  profileName?: string;
  /** Defaults to the region the profile's own stanza names. */
  region?: string;
  /** Defaults to `background`; see `aws-credentials.ts`. */
  use?: AwsCredentialUse;
}

/**
 * The profile background collection runs as, or a typed refusal.
 *
 * There is deliberately no fallback to "the only profile configured": a
 * monitoring designation is an operator saying "spend AWS API budget on this
 * account unattended", and inferring that from a project that happens to have
 * one profile would start billing someone who never asked. See
 * `resolveProjectAwsMonitoringProfile`.
 */
export function requireProjectMonitoringProfile(projectId: string): string {
  const project = findProject(projectId);
  if (!project) {
    throw new ProjectAwsProfileValidationError(`unknown project "${projectId}"`);
  }
  const profiles = getProjectAwsSsoProfiles(project);
  const designated = getProjectAwsMonitoringProfile(project);
  const resolved = resolveProjectAwsMonitoringProfile(profiles, designated);
  if (resolved) return resolved;

  // `resolveProjectAwsMonitoringProfile` returns null for three different
  // situations, and they are not the same problem to an operator, so re-derive
  // which one it was instead of reporting all three as "nothing designated".
  //
  // The SSO arm is reachable despite `validateProjectAwsMonitoringProfile`
  // rejecting an SSO designation at save time: a profile can be edited from
  // static or role to SSO after it was designated, and `projects.json` can be
  // hand-edited. That is precisely the case worth naming, because the fix is
  // "this profile cannot run unattended" rather than "you never picked one".
  const designatedProfile = designated ? profiles[designated] : undefined;
  const reason: MonitoringProfileProblem =
    designatedProfile && isProjectAwsSsoProfile(designatedProfile)
      ? 'interactive_sso'
      : 'not_designated';
  throw new MonitoringProfileRequiredError(projectId, designated, reason);
}

const KEY_SEPARATOR = '\u0000';

/** Anything with the one method {@link destroyProjectAwsClients} needs. */
interface DestroyableClient {
  destroy(): void;
}

const cloudWatchClients = new Map<string, CloudWatchClient>();
const ec2Clients = new Map<string, EC2Client>();
const ecsClients = new Map<string, ECSClient>();
const elbClients = new Map<string, ElasticLoadBalancingV2Client>();
const rdsClients = new Map<string, RDSClient>();
const lambdaClients = new Map<string, LambdaClient>();
const s3Clients = new Map<string, S3Client>();
const costExplorerClients = new Map<string, CostExplorerClient>();
const serviceQuotasClients = new Map<string, ServiceQuotasClient>();
const iamClients = new Map<string, IAMClient>();
const stsClients = new Map<string, STSClient>();
const cloudTrailClients = new Map<string, CloudTrailClient>();
const guardDutyClients = new Map<string, GuardDutyClient>();
const kmsClients = new Map<string, KMSClient>();
const s3ControlClients = new Map<string, S3ControlClient>();

/**
 * Every client cache, so adding a service means adding one map here rather than
 * remembering to extend the teardown loop. A cache missed by
 * `destroyProjectAwsClients` leaks sockets and, worse, survives a profile edit
 * still pinned to the region it was built for.
 */
const clientCaches: Array<Map<string, DestroyableClient>> = [
  cloudWatchClients,
  ec2Clients,
  ecsClients,
  elbClients,
  rdsClients,
  lambdaClients,
  s3Clients,
  costExplorerClients,
  serviceQuotasClients,
  iamClients,
  stsClients,
  cloudTrailClients,
  guardDutyClients,
  kmsClients,
  s3ControlClients,
];

/**
 * `use` is part of the key, not just a construction detail.
 *
 * A client is built around a credential provider that closed over its `use`,
 * and only the `background` provider refuses an SSO profile. Keying without
 * `use` would let an interactive client built first be handed back to a
 * background caller for the same project/profile/region, which is exactly the
 * unattended-SSO collection the split exists to prevent.
 */
function clientKey(
  projectId: string,
  profileName: string,
  region: string,
  use: AwsCredentialUse,
): string {
  return [projectId, profileName, region, use].join(KEY_SEPARATOR);
}

interface ResolvedTarget {
  profileName: string;
  region: string;
  use: AwsCredentialUse;
}

function resolveTarget(projectId: string, opts: ProjectAwsClientOpts): ResolvedTarget {
  const profileName = opts.profileName ?? requireProjectMonitoringProfile(projectId);
  return {
    profileName,
    region: opts.region ?? getProjectAwsProfileRegion(projectId, profileName),
    use: opts.use ?? 'background',
  };
}

/**
 * A CloudWatch client bound to one project profile and region.
 *
 * Throws {@link MonitoringProfileRequiredError} when the project has no usable
 * monitoring profile, so a collector fails at construction with an actionable
 * error rather than at the first `GetMetricData` with an AWS auth failure.
 */
export function getProjectCloudWatchClient(
  projectId: string,
  opts: ProjectAwsClientOpts = {},
): CloudWatchClient {
  const { profileName, region, use } = resolveTarget(projectId, opts);
  const key = clientKey(projectId, profileName, region, use);
  const existing = cloudWatchClients.get(key);
  if (existing) return existing;

  const client = new CloudWatchClient({
    region,
    // The facade, not a snapshot: the client re-enters the credential cache on
    // every signed request, so a rotated profile is picked up without
    // rebuilding the client.
    credentials: resolveProjectAwsCredentials(projectId, profileName, { use }),
  });
  cloudWatchClients.set(key, client);
  return client;
}

/**
 * An EC2 client bound to one project profile and region.
 *
 * Inventory sync (decision INFRA-SCOPE) is the caller: `DescribeInstances` is
 * the authoritative list of *existing* resources, where `ListMetrics` only ever
 * reports the ones that emitted a datapoint in the past two weeks. Same
 * refusal semantics as the CloudWatch client — an unusable monitoring profile
 * throws {@link MonitoringProfileRequiredError} at construction.
 */
export function getProjectEc2Client(projectId: string, opts: ProjectAwsClientOpts = {}): EC2Client {
  const { profileName, region, use } = resolveTarget(projectId, opts);
  const key = clientKey(projectId, profileName, region, use);
  const existing = ec2Clients.get(key);
  if (existing) return existing;

  const client = new EC2Client({
    region,
    credentials: resolveProjectAwsCredentials(projectId, profileName, { use }),
  });
  ec2Clients.set(key, client);
  return client;
}

/**
 * An ECS client bound to one project profile and region.
 *
 * Inventory sync calls `ListClusters` / `DescribeClusters` / `ListServices` /
 * `DescribeServices` through it. `DescribeClusters` is also where the Container
 * Insights setting comes from, which decides whether the paid
 * `ECS/ContainerInsights` metrics are collected at all — so this client is on
 * the path that keeps a disabled feature from being billed for.
 */
export function getProjectEcsClient(projectId: string, opts: ProjectAwsClientOpts = {}): ECSClient {
  const { profileName, region, use } = resolveTarget(projectId, opts);
  const key = clientKey(projectId, profileName, region, use);
  const existing = ecsClients.get(key);
  if (existing) return existing;

  const client = new ECSClient({
    region,
    credentials: resolveProjectAwsCredentials(projectId, profileName, { use }),
  });
  ecsClients.set(key, client);
  return client;
}

/**
 * An Elastic Load Balancing v2 client bound to one project profile and region.
 *
 * Serves both the `alb` and `nlb` scopes: ELBv2 has a single
 * `DescribeLoadBalancers` API returning every type, and the caller partitions on
 * the `Type` field. Inventory sync also calls `DescribeTargetGroups` and
 * `DescribeTags` through it — the latter because, unlike EC2 and NAT gateways,
 * an ELBv2 describe response carries no tags at all.
 */
export function getProjectElbV2Client(
  projectId: string,
  opts: ProjectAwsClientOpts = {},
): ElasticLoadBalancingV2Client {
  const { profileName, region, use } = resolveTarget(projectId, opts);
  const key = clientKey(projectId, profileName, region, use);
  const existing = elbClients.get(key);
  if (existing) return existing;

  const client = new ElasticLoadBalancingV2Client({
    region,
    credentials: resolveProjectAwsCredentials(projectId, profileName, { use }),
  });
  elbClients.set(key, client);
  return client;
}

/**
 * An RDS client bound to one project profile and region.
 *
 * Inventory sync calls `DescribeDBInstances` through it, and nothing else.
 * Instance tags come back inline on that response as `TagList`, so unlike ELBv2
 * there is no second tag call to make — and unlike S3 there is no per-resource
 * metadata read at all, which keeps an RDS scope to one paginated walk per
 * sweep.
 *
 * Nothing on this path touches data or logs. `rds:DownloadDBLogFilePortion` and
 * `rds:DownloadCompleteDBLogFile` are on `INFRA_IAM_FORBIDDEN_ACTIONS` and are
 * a named reason `ReadOnlyAccess` is the wrong grant for this integration.
 */
export function getProjectRdsClient(projectId: string, opts: ProjectAwsClientOpts = {}): RDSClient {
  const { profileName, region, use } = resolveTarget(projectId, opts);
  const key = clientKey(projectId, profileName, region, use);
  const existing = rdsClients.get(key);
  if (existing) return existing;

  const client = new RDSClient({
    region,
    credentials: resolveProjectAwsCredentials(projectId, profileName, { use }),
  });
  rdsClients.set(key, client);
  return client;
}

/**
 * A Service Quotas client bound to one project profile and region.
 *
 * Regional, unlike Cost Explorer: a quota's applied value differs per region,
 * and reading `us-east-1` while collecting usage in `eu-west-1` would compute
 * headroom against the wrong limit. So this deliberately honours `opts.region`.
 *
 * Only `ListServiceQuotas` is called through it. The per-quota `GetServiceQuota`
 * is granted in the published policy but unused here: listing is throttled at
 * 10 requests/second against `GetServiceQuota`'s 5, and returns up to 100 quotas
 * per page rather than one, so it wins on both axes by two orders of magnitude.
 */
export function getProjectServiceQuotasClient(
  projectId: string,
  opts: ProjectAwsClientOpts = {},
): ServiceQuotasClient {
  const { profileName, region, use } = resolveTarget(projectId, opts);
  const key = clientKey(projectId, profileName, region, use);
  const existing = serviceQuotasClients.get(key);
  if (existing) return existing;

  const client = new ServiceQuotasClient({
    region,
    credentials: resolveProjectAwsCredentials(projectId, profileName, { use }),
  });
  serviceQuotasClients.set(key, client);
  return client;
}

/**
 * A Lambda client bound to one project profile and region.
 *
 * Inventory sync calls `ListFunctions` and, per function, `ListTags`. The second
 * call is not optional bookkeeping: `ListFunctions` returns a
 * `FunctionConfiguration` with no tags on it at all, so without `ListTags` every
 * function reads as untagged — a tag-filtered scope would match nothing and no
 * function could ever carry the `environment` label that joins it to logs and
 * deployments. It is the same shape as the ELBv2 tag call, and the same class of
 * silent-empty-inventory bug if it is skipped.
 */
export function getProjectLambdaClient(
  projectId: string,
  opts: ProjectAwsClientOpts = {},
): LambdaClient {
  const { profileName, region, use } = resolveTarget(projectId, opts);
  const key = clientKey(projectId, profileName, region, use);
  const existing = lambdaClients.get(key);
  if (existing) return existing;

  const client = new LambdaClient({
    region,
    credentials: resolveProjectAwsCredentials(projectId, profileName, { use }),
  });
  lambdaClients.set(key, client);
  return client;
}

/**
 * An S3 client bound to one project profile and region.
 *
 * The region pinning is load-bearing here in a way it is not for the other
 * services, because S3 is the one API in this module that is partly global.
 * `ListBuckets` returns every bucket in the account from any endpoint, so a
 * scope has to narrow it — and AWS's own narrowing parameter comes with a
 * constraint: "Requests made to a Regional endpoint that is different from the
 * `bucket-region` parameter are not supported." A client built for the scope's
 * region is therefore the only client that may ask about that region's buckets.
 *
 * Nothing on this path reads object data. Inventory calls `ListBuckets`,
 * `GetBucketLocation`, `GetBucketTagging` and
 * `ListBucketMetricsConfigurations` — bucket metadata only, which is why
 * `s3:GetObject` is on `INFRA_IAM_FORBIDDEN_ACTIONS` rather than in the
 * published policy.
 */
export function getProjectS3Client(projectId: string, opts: ProjectAwsClientOpts = {}): S3Client {
  const { profileName, region, use } = resolveTarget(projectId, opts);
  const key = clientKey(projectId, profileName, region, use);
  const existing = s3Clients.get(key);
  if (existing) return existing;

  const client = new S3Client({
    region,
    credentials: resolveProjectAwsCredentials(projectId, profileName, { use }),
  });
  s3Clients.set(key, client);
  return client;
}

/** Anything constructed from a region and a credential provider. */
type RegionalClientCtor<C> = new (config: {
  region: string;
  credentials: ReturnType<typeof resolveProjectAwsCredentials>;
}) => C;

function cachedClient<C>(
  cache: Map<string, C>,
  Ctor: RegionalClientCtor<C>,
  projectId: string,
  opts: ProjectAwsClientOpts,
): C {
  const { profileName, region, use } = resolveTarget(projectId, opts);
  const key = clientKey(projectId, profileName, region, use);
  const existing = cache.get(key);
  if (existing) return existing;
  const client = new Ctor({
    region,
    credentials: resolveProjectAwsCredentials(projectId, profileName, { use }),
  });
  cache.set(key, client);
  return client;
}

/**
 * An IAM client bound to one project profile. IAM is global: one client per
 * profile region is enough, and the security posture scan queries it once per
 * run rather than per scope region.
 */
export function getProjectIamClient(projectId: string, opts: ProjectAwsClientOpts = {}): IAMClient {
  return cachedClient(iamClients, IAMClient, projectId, opts);
}

/** An STS client, used for `GetCallerIdentity` (the account id behind a profile). */
export function getProjectStsClient(projectId: string, opts: ProjectAwsClientOpts = {}): STSClient {
  return cachedClient(stsClients, STSClient, projectId, opts);
}

/** A CloudTrail client bound to one project profile and region. */
export function getProjectCloudTrailClient(
  projectId: string,
  opts: ProjectAwsClientOpts = {},
): CloudTrailClient {
  return cachedClient(cloudTrailClients, CloudTrailClient, projectId, opts);
}

/** A GuardDuty client bound to one project profile and region. */
export function getProjectGuardDutyClient(
  projectId: string,
  opts: ProjectAwsClientOpts = {},
): GuardDutyClient {
  return cachedClient(guardDutyClients, GuardDutyClient, projectId, opts);
}

/** A KMS client bound to one project profile and region. Metadata reads only. */
export function getProjectKmsClient(projectId: string, opts: ProjectAwsClientOpts = {}): KMSClient {
  return cachedClient(kmsClients, KMSClient, projectId, opts);
}

/**
 * An S3 Control client bound to one project profile. Used for the
 * account-level Block Public Access setting, which is one value per account.
 */
export function getProjectS3ControlClient(
  projectId: string,
  opts: ProjectAwsClientOpts = {},
): S3ControlClient {
  return cachedClient(s3ControlClients, S3ControlClient, projectId, opts);
}

/**
 * The single region every Cost Explorer request is signed for.
 *
 * Cost Explorer is not a regional service. AWS publishes exactly one endpoint
 * for it — `https://ce.us-east-1.amazonaws.com` — and billing data is
 * account-global, so there is nothing a second region could return. Signing for
 * anything else fails to resolve.
 */
export const COST_EXPLORER_REGION = 'us-east-1';

/**
 * A Cost Explorer client bound to one project profile.
 *
 * The profile's region is deliberately **ignored**, unlike every other factory
 * in this file. A monitoring profile configured for `eu-west-1` still reads its
 * spend from `us-east-1` because that is the only endpoint the service has —
 * see {@link COST_EXPLORER_REGION}. Honouring `opts.region` here would produce a
 * client that cannot resolve, and the failure would land in a background poller
 * where nobody is watching.
 *
 * The cache is still keyed on the pinned region rather than the requested one,
 * so callers asking for different regions share the one client they would have
 * been given anyway instead of accumulating identical connection pools.
 */
export function getProjectCostExplorerClient(
  projectId: string,
  opts: ProjectAwsClientOpts = {},
): CostExplorerClient {
  const { profileName, use } = resolveTarget(projectId, opts);
  const key = clientKey(projectId, profileName, COST_EXPLORER_REGION, use);
  const existing = costExplorerClients.get(key);
  if (existing) return existing;

  const client = new CostExplorerClient({
    region: COST_EXPLORER_REGION,
    credentials: resolveProjectAwsCredentials(projectId, profileName, { use }),
  });
  costExplorerClients.set(key, client);
  return client;
}

/** Destroy and drop cached clients. Omit `projectId` to drop all of them. */
export function destroyProjectAwsClients(projectId?: string): void {
  const prefix = projectId === undefined ? null : `${projectId}${KEY_SEPARATOR}`;
  for (const cache of clientCaches) {
    for (const [key, client] of cache) {
      if (prefix !== null && !key.startsWith(prefix)) continue;
      try {
        client.destroy();
      } catch {
        /* a client that cannot be destroyed is still one we are done with */
      }
      cache.delete(key);
    }
  }
}

/**
 * Forget everything cached about a project's AWS access: credentials and the
 * clients holding them.
 *
 * Single entry point on purpose. Callers that change what a profile means (the
 * profile editor) should not have to know that credentials and clients are
 * cached in two layers, and a caller that clears only one of them leaves a
 * client pinned to the old region.
 */
export function invalidateProjectAwsAccess(projectId?: string): void {
  invalidateProjectAwsCredentials(projectId);
  destroyProjectAwsClients(projectId);
}

export interface MonitoringAccessProbe {
  /**
   * The profile the probe used. On a refusal this is the profile the operator
   * designated (so the UI can name it), which is null only when nothing was
   * designated at all.
   */
  profile: string | null;
  /** Null when resolution failed before a region was determined. */
  region: string | null;
  /** True when the credentials resolved and CloudWatch answered. */
  reachable: boolean;
  /** Machine-readable failure cause; absent when reachable. */
  code?: string;
  /** Why a monitoring profile is unusable, when that is the failure. */
  reason?: MonitoringProfileProblem;
  /** Operator-facing failure detail; absent when reachable. */
  error?: string;
}

/**
 * Can this project actually be monitored right now?
 *
 * `DescribeAlarms` with `MaxRecords: 1` is the probe because it exercises the
 * whole path a collector depends on: profile resolution, credential
 * resolution, signing, regional endpoint reachability, and the `cloudwatch:`
 * IAM grant.
 *
 * On cost, precisely: `DescribeAlarms` is a `Requests`-usage-type call, so it
 * counts against the AWS Free Tier allowance of 1 million CloudWatch API
 * requests per month and is billed per 1,000 requests *beyond* that allowance.
 * It is not free in the unconditional sense — it is merely not one of the
 * three operations (`GetMetricData`, `GetInsightRuleReport`,
 * `GetMetricWidgetImage`) that AWS charges from the first call. This function
 * issues exactly one request per invocation and caches nothing, so the cost is
 * a direct function of how often a caller invokes it; poll it when a view
 * opens, not on a tight timer. `GetMetricData` is deliberately never used for
 * a status check.
 */
export async function probeProjectMonitoringAccess(
  projectId: string,
  opts: ProjectAwsClientOpts = {},
): Promise<MonitoringAccessProbe> {
  let profile: string | null = null;
  let region: string | null = null;
  try {
    const target = resolveTarget(projectId, opts);
    profile = target.profileName;
    region = target.region;
    const client = getProjectCloudWatchClient(projectId, target);
    await client.send(new DescribeAlarmsCommand({ MaxRecords: 1 }));
    return { profile, region, reachable: true };
  } catch (err) {
    if (err instanceof MonitoringProfileRequiredError) {
      return {
        profile: err.profileName,
        region,
        reachable: false,
        code: err.code,
        reason: err.reason,
        error: err.message,
      };
    }
    const e = err as { name?: string; message?: string };
    return {
      profile,
      region,
      reachable: false,
      code: e.name || 'unknown_error',
      error: e.message || String(err),
    };
  }
}

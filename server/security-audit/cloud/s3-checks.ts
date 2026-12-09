/**
 * S3 posture: account-level Block Public Access, and buckets that are public
 * through their policy or ACL.
 *
 * Buckets are listed account-wide rather than per scope region: a public
 * bucket leaks data wherever it lives, and listing is one call. Each bucket is
 * then read through a client for its own region, since S3 refuses most bucket
 * calls signed for another region.
 */

import {
  GetBucketAclCommand,
  GetBucketLocationCommand,
  GetBucketPolicyStatusCommand,
  GetPublicAccessBlockCommand,
  ListBucketsCommand,
  type PublicAccessBlockConfiguration,
} from '@aws-sdk/client-s3';
import { GetPublicAccessBlockCommand as GetAccountPublicAccessBlockCommand } from '@aws-sdk/client-s3-control';
import {
  CloudCallError,
  CloudTruncatedError,
  MAX_ITEMS_PER_REGION,
  isNamedError,
  mapLimit,
  type CloudCheck,
  type CloudCheckContext,
} from './types.js';

interface BlockSettings {
  BlockPublicAcls?: boolean;
  IgnorePublicAcls?: boolean;
  BlockPublicPolicy?: boolean;
  RestrictPublicBuckets?: boolean;
}

const ALL_KEYS: (keyof BlockSettings)[] = [
  'BlockPublicAcls',
  'IgnorePublicAcls',
  'BlockPublicPolicy',
  'RestrictPublicBuckets',
];

function causeOf(err: unknown): unknown {
  return err instanceof CloudCallError ? err.cause : err;
}

/** Account-level Block Public Access, or null when none is configured. */
export function getAccountBlock(ctx: CloudCheckContext): Promise<BlockSettings | null> {
  return ctx.memo('s3:account-block', async () => {
    try {
      const out = await ctx.call('s3:GetAccountPublicAccessBlock', () =>
        ctx.clients
          .s3Control()
          .send(new GetAccountPublicAccessBlockCommand({ AccountId: ctx.accountId })),
      );
      return out.PublicAccessBlockConfiguration ?? null;
    } catch (err) {
      if (isNamedError(causeOf(err), 'NoSuchPublicAccessBlockConfiguration')) return null;
      throw err;
    }
  });
}

export const s3AccountBlockCheck: CloudCheck = {
  id: 'aws.s3.account-public-access-block-off',
  title: 'S3 account-level Block Public Access is not fully on',
  severity: 'high',
  controls: ['CIS-AWS-2.1.4', 'SOC2-CC6.1'],
  requiredActions: ['s3:GetAccountPublicAccessBlock'],
  async run(ctx, report) {
    const block = await getAccountBlock(ctx);
    const off = ALL_KEYS.filter((k) => block?.[k] !== true);
    if (off.length === 0) return;
    report.finding({
      region: null,
      resource: `arn:${ctx.partition}:s3:::account/${ctx.accountId}`,
      title: `S3 Block Public Access is not fully on for account ${ctx.accountId}`,
      description:
        (block
          ? `These account-level settings are off: ${off.join(', ')}. `
          : 'No account-level Block Public Access configuration exists. ') +
        'Any bucket can then be made public by a policy or ACL. Fix: S3 > Block Public Access settings for this account, turn all four on, or ' +
        `\`aws s3control put-public-access-block --account-id ${ctx.accountId} --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true\`.`,
    });
  },
};

const PUBLIC_GRANTEES = new Set([
  'http://acs.amazonaws.com/groups/global/AllUsers',
  'http://acs.amazonaws.com/groups/global/AuthenticatedUsers',
]);

function normalizeLocation(loc: string | undefined | null): string {
  if (!loc) return 'us-east-1';
  if (loc === 'EU') return 'eu-west-1';
  return loc;
}

/** Fold the bucket's own settings into the account's (either one blocking wins). */
function effective(
  account: BlockSettings | null,
  bucket: PublicAccessBlockConfiguration | null,
): BlockSettings {
  const out: BlockSettings = {};
  for (const k of ALL_KEYS) out[k] = account?.[k] === true || bucket?.[k] === true;
  return out;
}

export const s3BucketPublicCheck: CloudCheck = {
  id: 'aws.s3.bucket-public',
  title: 'S3 bucket is public through its policy or ACL',
  severity: 'critical',
  controls: ['CIS-AWS-2.1.4', 'SOC2-CC6.1'],
  requiredActions: [
    's3:ListAllMyBuckets',
    's3:GetBucketLocation',
    's3:GetAccountPublicAccessBlock',
    's3:GetBucketPublicAccessBlock',
    's3:GetBucketPolicyStatus',
    's3:GetBucketAcl',
  ],
  async run(ctx, report) {
    let account: BlockSettings | null;
    try {
      account = await getAccountBlock(ctx);
    } catch (err) {
      // Unknown account setting: it may block every public policy and ACL, so
      // no bucket can be shown to be public. Report the rule not evaluated and
      // assert nothing rather than judge on the bucket setting alone.
      report.problem(err);
      return;
    }
    // Fully blocked at the account level: nothing can be public.
    if (account && ALL_KEYS.every((k) => account?.[k] === true)) return;

    const buckets: { name: string; region?: string }[] = [];
    let token: string | undefined;
    let truncated = false;
    do {
      const out = await ctx.call('s3:ListAllMyBuckets', () =>
        ctx.clients
          .s3(ctx.homeRegion)
          .send(new ListBucketsCommand({ MaxBuckets: 1000, ContinuationToken: token })),
      );
      for (const b of out.Buckets ?? []) {
        if (!b.Name) continue;
        if (buckets.length >= MAX_ITEMS_PER_REGION) {
          truncated = true;
          break;
        }
        buckets.push({ name: b.Name, region: b.BucketRegion });
      }
      token = truncated ? undefined : out.ContinuationToken;
    } while (token);
    if (truncated) report.problem(new CloudTruncatedError('buckets'));

    await mapLimit(buckets, 4, async ({ name, region: listedRegion }) => {
      if (ctx.signal?.aborted) return;
      try {
        let region = listedRegion;
        if (!region) {
          const loc = await ctx.call('s3:GetBucketLocation', () =>
            ctx.clients.s3(ctx.homeRegion).send(new GetBucketLocationCommand({ Bucket: name })),
          );
          region = normalizeLocation(loc.LocationConstraint);
        }
        const s3 = ctx.clients.s3(region);

        let bucketBlock: PublicAccessBlockConfiguration | null = null;
        try {
          const out = await ctx.call('s3:GetBucketPublicAccessBlock', () =>
            s3.send(new GetPublicAccessBlockCommand({ Bucket: name })),
          );
          bucketBlock = out.PublicAccessBlockConfiguration ?? null;
        } catch (err) {
          if (!isNamedError(causeOf(err), 'NoSuchPublicAccessBlockConfiguration')) throw err;
        }
        const eff = effective(account, bucketBlock);

        let policyPublic = false;
        if (!eff.RestrictPublicBuckets) {
          try {
            const out = await ctx.call('s3:GetBucketPolicyStatus', () =>
              s3.send(new GetBucketPolicyStatusCommand({ Bucket: name })),
            );
            policyPublic = out.PolicyStatus?.IsPublic === true;
          } catch (err) {
            if (!isNamedError(causeOf(err), 'NoSuchBucketPolicy')) throw err;
          }
        }

        let aclPublic = false;
        if (!eff.IgnorePublicAcls) {
          const acl = await ctx.call('s3:GetBucketAcl', () =>
            s3.send(new GetBucketAclCommand({ Bucket: name })),
          );
          aclPublic = (acl.Grants ?? []).some(
            (g) => g.Grantee?.Type === 'Group' && PUBLIC_GRANTEES.has(g.Grantee.URI ?? ''),
          );
        }

        if (!policyPublic && !aclPublic) return;
        const via = [policyPublic ? 'bucket policy' : null, aclPublic ? 'ACL' : null]
          .filter(Boolean)
          .join(' and ');
        report.finding({
          region: null,
          resource: `arn:${ctx.partition}:s3:::${name}`,
          title: `S3 bucket ${name} (${region}) is public via its ${via}`,
          description:
            `Bucket ${name} in ${region} grants public access through its ${via}, and Block Public Access does not stop it. ` +
            'Fix: if the bucket should not be public, turn on Block Public Access for it (`aws s3api put-public-access-block --bucket ' +
            `${name} --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true\`) ` +
            'and remove the public statement or grant. Serve intentionally public content through CloudFront with origin access control instead.',
        });
      } catch (err) {
        // A bucket policy that denies the scanner is common; report it and keep going.
        report.problem(err);
      }
    });
  },
};

export const S3_CHECKS: CloudCheck[] = [s3AccountBlockCheck, s3BucketPublicCheck];

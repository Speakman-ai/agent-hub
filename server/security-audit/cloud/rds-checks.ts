/**
 * RDS posture per scope region: publicly accessible or unencrypted instances,
 * and DB or cluster snapshots anyone can restore.
 */

import {
  DescribeDBClusterSnapshotAttributesCommand,
  DescribeDBClusterSnapshotsCommand,
  DescribeDBInstancesCommand,
  DescribeDBSnapshotAttributesCommand,
  DescribeDBSnapshotsCommand,
  type DBInstance,
} from '@aws-sdk/client-rds';
import {
  CloudTruncatedError,
  MAX_ITEMS_PER_REGION,
  arn,
  forEachRegion,
  type CloudCheck,
  type CloudCheckContext,
  type CheckReporter,
} from './types.js';

function describeInstances(ctx: CloudCheckContext, region: string): Promise<DBInstance[]> {
  return ctx.memo(`rds:instances:${region}`, async () => {
    const rds = ctx.clients.rds(region);
    const all: DBInstance[] = [];
    let marker: string | undefined;
    do {
      const out = await ctx.call('rds:DescribeDBInstances', () =>
        rds.send(new DescribeDBInstancesCommand({ Marker: marker, MaxRecords: 100 })),
      );
      all.push(...(out.DBInstances ?? []));
      marker = out.Marker;
    } while (marker);
    return all;
  });
}

function instanceArn(ctx: CloudCheckContext, region: string, db: DBInstance): string {
  return db.DBInstanceArn ?? arn(ctx, 'rds', region, `db:${db.DBInstanceIdentifier}`);
}

export const rdsPublicCheck: CloudCheck = {
  id: 'aws.rds.instance-public',
  title: 'RDS instance is publicly accessible',
  severity: 'high',
  controls: ['CIS-AWS-2.3.3', 'SOC2-CC6.6'],
  requiredActions: ['rds:DescribeDBInstances'],
  async run(ctx, report) {
    await forEachRegion(ctx, report, async (region) => {
      for (const db of await describeInstances(ctx, region)) {
        if (!db.DBInstanceIdentifier || db.PubliclyAccessible !== true) continue;
        report.finding({
          region,
          resource: instanceArn(ctx, region, db),
          title: `RDS instance ${db.DBInstanceIdentifier} (${region}) is publicly accessible`,
          description:
            `${db.Engine ?? 'RDS'} instance ${db.DBInstanceIdentifier} in ${region} has PubliclyAccessible=true, so its endpoint resolves to a public IP and only security groups stand between it and the internet. ` +
            `Fix: \`aws rds modify-db-instance --db-instance-identifier ${db.DBInstanceIdentifier} --no-publicly-accessible --apply-immediately --region ${region}\`.`,
        });
      }
    });
  },
};

export const rdsUnencryptedCheck: CloudCheck = {
  id: 'aws.rds.instance-unencrypted',
  title: 'RDS instance storage is not encrypted',
  severity: 'medium',
  controls: ['CIS-AWS-2.3.1', 'SOC2-CC6.1'],
  requiredActions: ['rds:DescribeDBInstances'],
  async run(ctx, report) {
    await forEachRegion(ctx, report, async (region) => {
      for (const db of await describeInstances(ctx, region)) {
        if (!db.DBInstanceIdentifier || db.StorageEncrypted !== false) continue;
        report.finding({
          region,
          resource: instanceArn(ctx, region, db),
          title: `RDS instance ${db.DBInstanceIdentifier} (${region}) is not encrypted at rest`,
          description:
            `Instance ${db.DBInstanceIdentifier} in ${region} has StorageEncrypted=false; its storage, backups and snapshots are unencrypted. ` +
            'Encryption cannot be turned on in place. Fix: snapshot the instance, copy the snapshot with `--kms-key-id`, restore the encrypted copy and cut over.',
        });
      }
    });
  },
};

type SnapshotKind = 'instance' | 'cluster';

async function reportPublicSnapshots(
  ctx: CloudCheckContext,
  report: CheckReporter,
  region: string,
  kind: SnapshotKind,
): Promise<void> {
  const rds = ctx.clients.rds(region);
  const manual: { id: string; arn?: string }[] = [];
  let marker: string | undefined;
  let truncated = false;
  do {
    if (kind === 'instance') {
      const out = await ctx.call('rds:DescribeDBSnapshots', () =>
        rds.send(
          new DescribeDBSnapshotsCommand({
            SnapshotType: 'manual',
            Marker: marker,
            MaxRecords: 100,
          }),
        ),
      );
      for (const s of out.DBSnapshots ?? []) {
        if (s.DBSnapshotIdentifier)
          manual.push({ id: s.DBSnapshotIdentifier, arn: s.DBSnapshotArn });
      }
      marker = out.Marker;
    } else {
      const out = await ctx.call('rds:DescribeDBClusterSnapshots', () =>
        rds.send(
          new DescribeDBClusterSnapshotsCommand({
            SnapshotType: 'manual',
            Marker: marker,
            MaxRecords: 100,
          }),
        ),
      );
      for (const s of out.DBClusterSnapshots ?? []) {
        if (s.DBClusterSnapshotIdentifier) {
          manual.push({ id: s.DBClusterSnapshotIdentifier, arn: s.DBClusterSnapshotArn });
        }
      }
      marker = out.Marker;
    }
    if (manual.length > MAX_ITEMS_PER_REGION) {
      truncated = true;
      manual.length = MAX_ITEMS_PER_REGION;
      marker = undefined;
    }
  } while (marker);
  if (truncated) report.problem(new CloudTruncatedError(`RDS ${kind} snapshots`), region);

  for (const snap of manual) {
    if (ctx.signal?.aborted) return;
    const values =
      kind === 'instance'
        ? (
            await ctx.call('rds:DescribeDBSnapshotAttributes', () =>
              rds.send(new DescribeDBSnapshotAttributesCommand({ DBSnapshotIdentifier: snap.id })),
            )
          ).DBSnapshotAttributesResult?.DBSnapshotAttributes
        : (
            await ctx.call('rds:DescribeDBClusterSnapshotAttributes', () =>
              rds.send(
                new DescribeDBClusterSnapshotAttributesCommand({
                  DBClusterSnapshotIdentifier: snap.id,
                }),
              ),
            )
          ).DBClusterSnapshotAttributesResult?.DBClusterSnapshotAttributes;
    const isPublic = (values ?? []).some(
      (a) => a.AttributeName === 'restore' && (a.AttributeValues ?? []).includes('all'),
    );
    if (!isPublic) continue;
    const flag =
      kind === 'instance' ? '--db-snapshot-identifier' : '--db-cluster-snapshot-identifier';
    const cmd =
      kind === 'instance' ? 'modify-db-snapshot-attribute' : 'modify-db-cluster-snapshot-attribute';
    report.finding({
      region,
      resource:
        snap.arn ??
        arn(
          ctx,
          'rds',
          region,
          `${kind === 'instance' ? 'snapshot' : 'cluster-snapshot'}:${snap.id}`,
        ),
      title: `RDS ${kind === 'instance' ? 'DB' : 'cluster'} snapshot ${snap.id} (${region}) is public`,
      description:
        `Manual snapshot ${snap.id} in ${region} has restore=all, so any AWS account can restore a copy of the database. ` +
        `Fix: \`aws rds ${cmd} ${flag} ${snap.id} --attribute-name restore --values-to-remove all --region ${region}\`.`,
    });
  }
}

export const rdsSnapshotPublicCheck: CloudCheck = {
  id: 'aws.rds.snapshot-public',
  title: 'RDS snapshot is public',
  severity: 'critical',
  controls: ['SOC2-CC6.1'],
  cisNotApplicable: 'CIS AWS Foundations v3.0 has no requirement on public snapshots.',
  requiredActions: [
    'rds:DescribeDBSnapshots',
    'rds:DescribeDBSnapshotAttributes',
    'rds:DescribeDBClusterSnapshots',
    'rds:DescribeDBClusterSnapshotAttributes',
  ],
  async run(ctx, report) {
    await forEachRegion(ctx, report, async (region) => {
      await reportPublicSnapshots(ctx, report, region, 'instance');
      await reportPublicSnapshots(ctx, report, region, 'cluster');
    });
  },
};

export const RDS_CHECKS: CloudCheck[] = [
  rdsPublicCheck,
  rdsUnencryptedCheck,
  rdsSnapshotPublicCheck,
];

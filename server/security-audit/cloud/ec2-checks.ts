/**
 * EC2 and EBS posture, per scope region: security groups open to the
 * internet on admin or database ports, EBS encryption by default, public EBS
 * snapshots and instances that still accept IMDSv1.
 */

import {
  DescribeInstancesCommand,
  DescribeSecurityGroupsCommand,
  DescribeSnapshotsCommand,
  GetEbsEncryptionByDefaultCommand,
  type IpPermission,
} from '@aws-sdk/client-ec2';
import {
  CloudTruncatedError,
  MAX_ITEMS_PER_REGION,
  arn,
  forEachRegion,
  regionResource,
  type CloudCheck,
} from './types.js';

/** Remote administration ports (CIS 5.2 / 5.3). */
export const ADMIN_PORTS: Record<number, string> = { 22: 'SSH', 3389: 'RDP' };
/** Database and cache ports that should never face the internet. */
export const DATABASE_PORTS: Record<number, string> = {
  3306: 'MySQL',
  5432: 'PostgreSQL',
  1433: 'SQL Server',
  27017: 'MongoDB',
  6379: 'Redis',
  9200: 'Elasticsearch',
};

const OPEN_V4 = '0.0.0.0/0';
const OPEN_V6 = '::/0';

interface Exposure {
  /** Port labels, e.g. `22 (SSH)` or `all ports`. */
  ports: Set<string>;
  v4: boolean;
  v6: boolean;
  admin: boolean;
}

/** Which watched ports one ingress rule opens to the internet, if any. */
export function exposedPorts(perm: IpPermission): {
  labels: string[];
  admin: boolean;
  v4: boolean;
  v6: boolean;
} {
  const v4 = (perm.IpRanges ?? []).some((r) => r.CidrIp === OPEN_V4);
  const v6 = (perm.Ipv6Ranges ?? []).some((r) => r.CidrIpv6 === OPEN_V6);
  if (!v4 && !v6) return { labels: [], admin: false, v4, v6 };
  if (perm.IpProtocol === '-1') return { labels: ['all ports'], admin: true, v4, v6 };
  // Admin and database ports are TCP (Redis/Mongo/etc. too). UDP-only and
  // ICMP rules are not what this rule is about.
  if (perm.IpProtocol !== 'tcp' && perm.IpProtocol !== '6') {
    return { labels: [], admin: false, v4, v6 };
  }
  const from = perm.FromPort ?? 0;
  const to = perm.ToPort ?? 65535;
  if (from <= 0 && to >= 65535) return { labels: ['all ports'], admin: true, v4, v6 };
  const labels: string[] = [];
  let admin = false;
  for (const [table, isAdmin] of [
    [ADMIN_PORTS, true],
    [DATABASE_PORTS, false],
  ] as const) {
    for (const [port, name] of Object.entries(table)) {
      const p = Number(port);
      if (p >= from && p <= to) {
        labels.push(`${p} (${name})`);
        if (isAdmin) admin = true;
      }
    }
  }
  return { labels, admin, v4, v6 };
}

export const securityGroupOpenCheck: CloudCheck = {
  id: 'aws.ec2.security-group-open-ports',
  title: 'Security group allows internet ingress to admin or database ports',
  severity: 'high',
  controls: ['CIS-AWS-5.2', 'CIS-AWS-5.3', 'SOC2-CC6.6'],
  requiredActions: ['ec2:DescribeSecurityGroups'],
  async run(ctx, report) {
    await forEachRegion(ctx, report, async (region) => {
      const ec2 = ctx.clients.ec2(region);
      let token: string | undefined;
      do {
        const out = await ctx.call('ec2:DescribeSecurityGroups', () =>
          ec2.send(new DescribeSecurityGroupsCommand({ NextToken: token, MaxResults: 1000 })),
        );
        for (const sg of out.SecurityGroups ?? []) {
          if (!sg.GroupId) continue;
          const exposure: Exposure = { ports: new Set(), v4: false, v6: false, admin: false };
          for (const perm of sg.IpPermissions ?? []) {
            const e = exposedPorts(perm);
            if (e.labels.length === 0) continue;
            e.labels.forEach((l) => exposure.ports.add(l));
            exposure.v4 ||= e.v4;
            exposure.v6 ||= e.v6;
            exposure.admin ||= e.admin;
          }
          if (exposure.ports.size === 0) continue;
          const sources = [exposure.v4 ? OPEN_V4 : null, exposure.v6 ? OPEN_V6 : null]
            .filter(Boolean)
            .join(' and ');
          const ports = [...exposure.ports].join(', ');
          report.finding({
            region,
            resource: arn(ctx, 'ec2', region, `security-group/${sg.GroupId}`),
            title: `Security group ${sg.GroupId} (${region}) is open to ${sources} on ${ports}`,
            description:
              `Security group ${sg.GroupId}${sg.GroupName ? ` (${sg.GroupName})` : ''}${sg.VpcId ? ` in ${sg.VpcId}` : ''}, region ${region}, ` +
              `allows inbound traffic from ${sources} to ${ports}. ` +
              'Fix: replace the rule with one limited to known CIDRs or another security group, or use SSM Session Manager instead of open SSH/RDP. ' +
              `\`aws ec2 revoke-security-group-ingress --group-id ${sg.GroupId} --region ${region} ...\` removes the rule.`,
            controls: [
              ...(exposure.admin && exposure.v4 ? ['CIS-AWS-5.2'] : []),
              ...(exposure.admin && exposure.v6 ? ['CIS-AWS-5.3'] : []),
              'SOC2-CC6.6',
            ],
          });
        }
        token = out.NextToken;
      } while (token);
    });
  },
};

export const ebsDefaultEncryptionCheck: CloudCheck = {
  id: 'aws.ec2.ebs-default-encryption-off',
  title: 'EBS encryption by default is off',
  severity: 'medium',
  // At-rest encryption sits under CC6.1 ("uses encryption to protect data");
  // CC6.7 is about data in transmission.
  controls: ['CIS-AWS-2.2.1', 'SOC2-CC6.1'],
  requiredActions: ['ec2:GetEbsEncryptionByDefault'],
  async run(ctx, report) {
    await forEachRegion(ctx, report, async (region) => {
      const out = await ctx.call('ec2:GetEbsEncryptionByDefault', () =>
        ctx.clients.ec2(region).send(new GetEbsEncryptionByDefaultCommand({})),
      );
      if (out.EbsEncryptionByDefault === true) return;
      report.finding({
        region,
        resource: regionResource(ctx, region),
        title: `EBS encryption by default is off in ${region}`,
        description:
          `New EBS volumes in ${region} are created unencrypted unless the caller asks. ` +
          `Fix: EC2 > Settings > EBS encryption in ${region}, or \`aws ec2 enable-ebs-encryption-by-default --region ${region}\`. Existing volumes are not changed.`,
      });
    });
  },
};

export const ebsSnapshotPublicCheck: CloudCheck = {
  id: 'aws.ec2.ebs-snapshot-public',
  title: 'EBS snapshot is public',
  severity: 'critical',
  controls: ['SOC2-CC6.1'],
  cisNotApplicable: 'CIS AWS Foundations v3.0 has no requirement on public snapshots.',
  requiredActions: ['ec2:DescribeSnapshots'],
  async run(ctx, report) {
    await forEachRegion(ctx, report, async (region) => {
      const ec2 = ctx.clients.ec2(region);
      let token: string | undefined;
      let seen = 0;
      do {
        // RestorableByUserIds=all with OwnerIds=self returns exactly this
        // account's snapshots that anyone can restore.
        const out = await ctx.call('ec2:DescribeSnapshots', () =>
          ec2.send(
            new DescribeSnapshotsCommand({
              OwnerIds: ['self'],
              RestorableByUserIds: ['all'],
              NextToken: token,
              MaxResults: 1000,
            }),
          ),
        );
        for (const snap of out.Snapshots ?? []) {
          if (!snap.SnapshotId) continue;
          if (++seen > MAX_ITEMS_PER_REGION) {
            report.problem(new CloudTruncatedError('public EBS snapshots'), region);
            return;
          }
          report.finding({
            region,
            resource: arn(ctx, 'ec2', region, `snapshot/${snap.SnapshotId}`),
            title: `EBS snapshot ${snap.SnapshotId} (${region}) is public`,
            description:
              `Snapshot ${snap.SnapshotId}${snap.VolumeId ? ` of ${snap.VolumeId}` : ''} in ${region} can be restored by any AWS account, which copies the disk contents. ` +
              `Fix: \`aws ec2 modify-snapshot-attribute --snapshot-id ${snap.SnapshotId} --attribute createVolumePermission --operation-type remove --group-names all --region ${region}\`, ` +
              'and turn on EBS snapshot Block Public Access for the region.',
          });
        }
        token = out.NextToken;
      } while (token);
    });
  },
};

export const imdsv2Check: CloudCheck = {
  id: 'aws.ec2.imdsv2-not-required',
  title: 'EC2 instance does not require IMDSv2',
  severity: 'medium',
  controls: ['CIS-AWS-5.6', 'SOC2-CC6.6'],
  requiredActions: ['ec2:DescribeInstances'],
  async run(ctx, report) {
    await forEachRegion(ctx, report, async (region) => {
      const ec2 = ctx.clients.ec2(region);
      let token: string | undefined;
      do {
        const out = await ctx.call('ec2:DescribeInstances', () =>
          ec2.send(new DescribeInstancesCommand({ NextToken: token, MaxResults: 1000 })),
        );
        for (const res of out.Reservations ?? []) {
          for (const inst of res.Instances ?? []) {
            if (!inst.InstanceId) continue;
            const state = inst.State?.Name;
            if (state === 'terminated' || state === 'shutting-down') continue;
            const meta = inst.MetadataOptions;
            if (meta?.HttpEndpoint === 'disabled') continue;
            if (meta?.HttpTokens === 'required') continue;
            report.finding({
              region,
              resource: arn(ctx, 'ec2', region, `instance/${inst.InstanceId}`),
              title: `EC2 instance ${inst.InstanceId} (${region}) accepts IMDSv1`,
              description:
                `Instance ${inst.InstanceId} in ${region} has HttpTokens=${meta?.HttpTokens ?? 'optional'}, so an SSRF in anything it runs can read its role credentials from the metadata service. ` +
                `Fix: \`aws ec2 modify-instance-metadata-options --instance-id ${inst.InstanceId} --http-tokens required --region ${region}\` after confirming its SDKs support IMDSv2.`,
            });
          }
        }
        token = out.NextToken;
      } while (token);
    });
  },
};

export const EC2_CHECKS: CloudCheck[] = [
  securityGroupOpenCheck,
  ebsDefaultEncryptionCheck,
  ebsSnapshotPublicCheck,
  imdsv2Check,
];

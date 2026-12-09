import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { MonitoringProfileRequiredError } from '../../infra/aws-credentials.js';
import { SECURITY_SCAN_SCHEMA, createScanFindingsStore } from '../scan-findings-store.js';
import type { ScanRunResult } from '../scan-types.js';
import { createAwsCloudScanner, NO_AWS_PROFILE_MESSAGE } from './aws-scanner.js';
import { CLOUD_CHECKS } from './checks.js';
import { accessKeyAgeCheck, parseCredentialReport, passwordPolicyCheck } from './iam-checks.js';
import { exposedPorts } from './ec2-checks.js';
import {
  cloudFingerprint,
  MAX_ITEMS_PER_REGION,
  type CloudCheck,
  type CloudClients,
} from './types.js';

const ACCOUNT = '111122223333';
const NOW = Date.parse('2026-12-01T00:00:00Z');
const daysAgo = (n: number) => new Date(NOW - n * 86_400_000).toISOString();

type Handler = (input: any, region: string) => unknown;
type World = Record<string, Handler>;

function awsError(name: string): Error {
  return Object.assign(new Error(`${name} from fake AWS`), { name });
}

const REPORT_COLUMNS = [
  'user',
  'arn',
  'password_enabled',
  'mfa_active',
  'access_key_1_active',
  'access_key_1_last_rotated',
  'access_key_1_last_used_date',
  'access_key_2_active',
  'access_key_2_last_rotated',
  'access_key_2_last_used_date',
];

function reportCsv(rows: Record<string, string>[]): string {
  const lines = [REPORT_COLUMNS.join(',')];
  const cell = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  for (const r of rows) lines.push(REPORT_COLUMNS.map((c) => cell(r[c] ?? 'N/A')).join(','));
  return lines.join('\n');
}

const cleanRoot = {
  user: '<root_account>',
  arn: `arn:aws:iam::${ACCOUNT}:root`,
  password_enabled: 'not_supported',
  mfa_active: 'true',
  access_key_1_active: 'false',
  access_key_2_active: 'false',
};
const cleanUser = {
  user: 'alice',
  arn: `arn:aws:iam::${ACCOUNT}:user/alice`,
  password_enabled: 'true',
  mfa_active: 'true',
  access_key_1_active: 'true',
  access_key_1_last_rotated: daysAgo(10),
  access_key_1_last_used_date: daysAgo(1),
  access_key_2_active: 'false',
};

const allBlocked = {
  BlockPublicAcls: true,
  IgnorePublicAcls: true,
  BlockPublicPolicy: true,
  RestrictPublicBuckets: true,
};

/** An account where every check passes. */
function cleanWorld(): World {
  return {
    'iam:GenerateCredentialReport': () => ({ State: 'COMPLETE' }),
    'iam:GetCredentialReport': () => ({
      Content: Buffer.from(reportCsv([cleanRoot, cleanUser])),
    }),
    'iam:GetAccountPasswordPolicy': () => ({
      PasswordPolicy: { MinimumPasswordLength: 14, PasswordReusePrevention: 24 },
    }),
    's3control:GetPublicAccessBlock': () => ({ PublicAccessBlockConfiguration: allBlocked }),
    's3:ListBuckets': () => ({ Buckets: [{ Name: 'b1', BucketRegion: 'us-east-1' }] }),
    's3:GetPublicAccessBlock': () => {
      throw awsError('NoSuchPublicAccessBlockConfiguration');
    },
    's3:GetBucketPolicyStatus': () => ({ PolicyStatus: { IsPublic: false } }),
    's3:GetBucketAcl': () => ({ Grants: [] }),
    's3:GetBucketLocation': () => ({ LocationConstraint: 'EU' }),
    'ec2:DescribeSecurityGroups': () => ({
      SecurityGroups: [
        {
          GroupId: 'sg-web',
          IpPermissions: [
            { IpProtocol: 'tcp', FromPort: 443, ToPort: 443, IpRanges: [{ CidrIp: '0.0.0.0/0' }] },
            { IpProtocol: 'tcp', FromPort: 22, ToPort: 22, IpRanges: [{ CidrIp: '10.0.0.0/8' }] },
          ],
        },
      ],
    }),
    'ec2:GetEbsEncryptionByDefault': () => ({ EbsEncryptionByDefault: true }),
    'ec2:DescribeSnapshots': () => ({ Snapshots: [] }),
    'ec2:DescribeInstances': () => ({
      Reservations: [
        {
          Instances: [
            {
              InstanceId: 'i-1',
              State: { Name: 'running' },
              MetadataOptions: { HttpTokens: 'required' },
            },
          ],
        },
      ],
    }),
    'cloudtrail:DescribeTrails': () => ({
      trailList: [
        {
          Name: 'main',
          TrailARN: `arn:aws:cloudtrail:us-east-1:${ACCOUNT}:trail/main`,
          HomeRegion: 'us-east-1',
          IsMultiRegionTrail: true,
          LogFileValidationEnabled: true,
        },
      ],
    }),
    'cloudtrail:GetTrailStatus': () => ({ IsLogging: true }),
    'guardduty:ListDetectors': () => ({ DetectorIds: ['d1'] }),
    'guardduty:GetDetector': () => ({ Status: 'ENABLED' }),
    'rds:DescribeDBInstances': () => ({
      DBInstances: [
        { DBInstanceIdentifier: 'db1', PubliclyAccessible: false, StorageEncrypted: true },
      ],
    }),
    'rds:DescribeDBSnapshots': () => ({ DBSnapshots: [{ DBSnapshotIdentifier: 'snap1' }] }),
    'rds:DescribeDBSnapshotAttributes': () => ({
      DBSnapshotAttributesResult: {
        DBSnapshotAttributes: [{ AttributeName: 'restore', AttributeValues: ['444455556666'] }],
      },
    }),
    'rds:DescribeDBClusterSnapshots': () => ({ DBClusterSnapshots: [] }),
    'rds:DescribeDBClusterSnapshotAttributes': () => ({}),
    'kms:ListKeys': () => ({ Keys: [{ KeyId: 'k1' }] }),
    'kms:DescribeKey': () => ({
      KeyMetadata: {
        KeyId: 'k1',
        Arn: `arn:aws:kms:eu-west-1:${ACCOUNT}:key/k1`,
        KeyManager: 'CUSTOMER',
        KeyState: 'Enabled',
        KeySpec: 'SYMMETRIC_DEFAULT',
        Origin: 'AWS_KMS',
      },
    }),
    'kms:GetKeyRotationStatus': () => ({ KeyRotationEnabled: true }),
  };
}

interface Harness {
  calls: { op: string; region: string }[];
  run(opts?: { checks?: readonly CloudCheck[]; regions?: string[] }): Promise<ScanRunResult>;
  sleep: ReturnType<typeof vi.fn>;
}

function harness(overrides: World = {}): Harness {
  const world: World = { ...cleanWorld(), ...overrides };
  const calls: { op: string; region: string }[] = [];
  const client = (service: string, region: string) => ({
    send: async (command: { constructor: { name: string }; input: unknown }) => {
      const op = `${service}:${command.constructor.name.replace(/Command$/, '')}`;
      calls.push({ op, region });
      const handler = world[op];
      if (!handler) throw new Error(`no fake for ${op}`);
      return handler(command.input, region);
    },
  });
  const clients = (homeRegion: string): CloudClients =>
    ({
      iam: () => client('iam', homeRegion),
      s3Control: () => client('s3control', homeRegion),
      s3: (r: string) => client('s3', r),
      ec2: (r: string) => client('ec2', r),
      rds: (r: string) => client('rds', r),
      cloudTrail: (r: string) => client('cloudtrail', r),
      guardDuty: (r: string) => client('guardduty', r),
      kms: (r: string) => client('kms', r),
    }) as unknown as CloudClients;
  const sleep = vi.fn(async () => {});
  return {
    calls,
    sleep,
    run: ({ checks = CLOUD_CHECKS, regions = ['eu-west-1'] } = {}) =>
      createAwsCloudScanner({
        resolveProfile: () => 'monitor',
        scopeRegions: () => regions,
        profileRegion: () => 'us-east-1',
        identity: async () => ({ accountId: ACCOUNT, partition: 'aws' }),
        clients: (_p, _profile, home) => clients(home),
        checks,
        sleep,
        now: () => NOW,
      }).run({ projectId: 'p1', ref: 'cloud' }),
  };
}

const byId = (id: string) => {
  const c = CLOUD_CHECKS.find((x) => x.id === id);
  if (!c) throw new Error(`no check ${id}`);
  return c;
};

interface Case {
  id: string;
  fail: World;
  /** Substring the failing finding's title must contain. */
  title: string;
  /** Override for the passing world, when the clean world skips the code path. */
  pass?: World;
}

const publicBucketWorld: World = {
  's3control:GetPublicAccessBlock': () => {
    throw awsError('NoSuchPublicAccessBlockConfiguration');
  },
};

const CASES: Case[] = [
  {
    id: 'aws.iam.root-mfa',
    fail: {
      'iam:GetCredentialReport': () => ({
        Content: Buffer.from(reportCsv([{ ...cleanRoot, mfa_active: 'false' }])),
      }),
    },
    title: 'has no MFA',
  },
  {
    id: 'aws.iam.root-access-keys',
    fail: {
      'iam:GetCredentialReport': () => ({
        Content: Buffer.from(reportCsv([{ ...cleanRoot, access_key_1_active: 'true' }])),
      }),
    },
    title: '1 active access key',
  },
  {
    id: 'aws.iam.user-console-no-mfa',
    fail: {
      'iam:GetCredentialReport': () => ({
        Content: Buffer.from(reportCsv([cleanRoot, { ...cleanUser, mfa_active: 'false' }])),
      }),
    },
    title: 'alice can sign in to the console without MFA',
  },
  {
    id: 'aws.iam.access-key-stale',
    fail: {
      'iam:GetCredentialReport': () => ({
        Content: Buffer.from(
          reportCsv([cleanRoot, { ...cleanUser, access_key_1_last_rotated: daysAgo(200) }]),
        ),
      }),
    },
    title: 'Access key 1 of IAM user alice is old',
  },
  {
    id: 'aws.iam.password-policy-weak',
    fail: {
      'iam:GetAccountPasswordPolicy': () => ({
        PasswordPolicy: { MinimumPasswordLength: 8 },
      }),
    },
    title: 'password policy is weak',
  },
  {
    id: 'aws.s3.account-public-access-block-off',
    fail: {
      's3control:GetPublicAccessBlock': () => ({
        PublicAccessBlockConfiguration: { ...allBlocked, RestrictPublicBuckets: false },
      }),
    },
    title: 'not fully on',
  },
  {
    id: 'aws.s3.bucket-public',
    pass: publicBucketWorld,
    fail: {
      ...publicBucketWorld,
      's3:GetBucketPolicyStatus': () => ({ PolicyStatus: { IsPublic: true } }),
    },
    title: 'S3 bucket b1 (us-east-1) is public via its bucket policy',
  },
  {
    id: 'aws.ec2.security-group-open-ports',
    fail: {
      'ec2:DescribeSecurityGroups': () => ({
        SecurityGroups: [
          {
            GroupId: 'sg-db',
            IpPermissions: [
              {
                IpProtocol: 'tcp',
                FromPort: 5432,
                ToPort: 5432,
                Ipv6Ranges: [{ CidrIpv6: '::/0' }],
              },
            ],
          },
        ],
      }),
    },
    title: 'sg-db (eu-west-1) is open to ::/0 on 5432 (PostgreSQL)',
  },
  {
    id: 'aws.ec2.ebs-default-encryption-off',
    fail: { 'ec2:GetEbsEncryptionByDefault': () => ({ EbsEncryptionByDefault: false }) },
    title: 'EBS encryption by default is off in eu-west-1',
  },
  {
    id: 'aws.ec2.ebs-snapshot-public',
    fail: {
      'ec2:DescribeSnapshots': (input) => {
        expect(input).toMatchObject({ OwnerIds: ['self'], RestorableByUserIds: ['all'] });
        return { Snapshots: [{ SnapshotId: 'snap-0abc', VolumeId: 'vol-1' }] };
      },
    },
    title: 'EBS snapshot snap-0abc (eu-west-1) is public',
  },
  {
    id: 'aws.ec2.imdsv2-not-required',
    fail: {
      'ec2:DescribeInstances': () => ({
        Reservations: [
          {
            Instances: [
              {
                InstanceId: 'i-9',
                State: { Name: 'running' },
                MetadataOptions: { HttpTokens: 'optional' },
              },
            ],
          },
        ],
      }),
    },
    title: 'i-9 (eu-west-1) accepts IMDSv1',
  },
  {
    id: 'aws.cloudtrail.no-multi-region-trail',
    fail: { 'cloudtrail:GetTrailStatus': () => ({ IsLogging: false }) },
    title: 'has no logging multi-region CloudTrail trail',
  },
  {
    id: 'aws.cloudtrail.log-validation-off',
    fail: {
      'cloudtrail:DescribeTrails': () => ({
        trailList: [
          {
            Name: 'main',
            TrailARN: `arn:aws:cloudtrail:us-east-1:${ACCOUNT}:trail/main`,
            IsMultiRegionTrail: true,
            LogFileValidationEnabled: false,
          },
        ],
      }),
    },
    title: 'main has log file validation off',
  },
  {
    id: 'aws.guardduty.disabled',
    fail: { 'guardduty:ListDetectors': () => ({ DetectorIds: [] }) },
    title: 'GuardDuty is not enabled in eu-west-1',
  },
  {
    id: 'aws.rds.instance-public',
    fail: {
      'rds:DescribeDBInstances': () => ({
        DBInstances: [
          { DBInstanceIdentifier: 'db1', PubliclyAccessible: true, StorageEncrypted: true },
        ],
      }),
    },
    title: 'db1 (eu-west-1) is publicly accessible',
  },
  {
    id: 'aws.rds.instance-unencrypted',
    fail: {
      'rds:DescribeDBInstances': () => ({
        DBInstances: [
          { DBInstanceIdentifier: 'db1', PubliclyAccessible: false, StorageEncrypted: false },
        ],
      }),
    },
    title: 'db1 (eu-west-1) is not encrypted at rest',
  },
  {
    id: 'aws.rds.snapshot-public',
    fail: {
      'rds:DescribeDBSnapshotAttributes': () => ({
        DBSnapshotAttributesResult: {
          DBSnapshotAttributes: [{ AttributeName: 'restore', AttributeValues: ['all'] }],
        },
      }),
    },
    title: 'RDS DB snapshot snap1 (eu-west-1) is public',
  },
  {
    id: 'aws.kms.key-rotation-off',
    fail: { 'kms:GetKeyRotationStatus': () => ({ KeyRotationEnabled: false }) },
    title: 'KMS key k1 (eu-west-1) has automatic rotation off',
  },
];

describe('AWS posture checks', () => {
  it('has a pass and a fail case for every check', () => {
    expect(CASES.map((c) => c.id).sort()).toEqual(CLOUD_CHECKS.map((c) => c.id).sort());
  });

  for (const c of CASES) {
    describe(c.id, () => {
      it('passes on a compliant account', async () => {
        const result = await harness(c.pass).run({ checks: [byId(c.id)] });
        expect(result.notEvaluated).toBeUndefined();
        expect(result.findings).toEqual([]);
      });

      it('reports the misconfiguration', async () => {
        const check = byId(c.id);
        const result = await harness(c.fail).run({ checks: [check] });
        expect(result.notEvaluated).toBeUndefined();
        expect(result.findings).toHaveLength(1);
        const f = result.findings[0];
        expect(f.ruleId).toBe(c.id);
        expect(f.title).toContain(c.title);
        expect(f.severity).toBe(check.severity);
        expect(f.filePath).toBeUndefined();
        expect(f.resource).toBeTruthy();
        expect(f.fingerprint).toBe(cloudFingerprint(ACCOUNT, c.id, f.resource as string));
        expect(f.controls.some((x) => x.startsWith('SOC2-'))).toBe(true);
        expect(f.description).toMatch(/Fix:/);
      });

      it('marks the check not evaluated when its first call is denied', async () => {
        const check = byId(c.id);
        // Deny every action this check needs.
        const denied: World = {};
        for (const action of check.requiredActions) {
          const [service, op] = action.split(':');
          const map: Record<string, string> = {
            ListAllMyBuckets: 'ListBuckets',
            GetBucketPublicAccessBlock: 'GetPublicAccessBlock',
          };
          const svc =
            service === 's3' && op === 'GetAccountPublicAccessBlock' ? 's3control' : service;
          const name = svc === 's3control' ? 'GetPublicAccessBlock' : (map[op] ?? op);
          denied[`${svc}:${name}`] = () => {
            throw awsError(service === 'ec2' ? 'UnauthorizedOperation' : 'AccessDenied');
          };
        }
        const result = await harness({ ...c.fail, ...denied }).run({ checks: [check] });
        expect(result.findings).toEqual([]);
        expect(result.notEvaluated).toHaveLength(1);
        expect(result.notEvaluated?.[0].ruleId).toBe(c.id);
        expect(result.notEvaluated?.[0].reason).toMatch(/^access denied: /);
      });
    });
  }
});

describe('createAwsCloudScanner', () => {
  it('reports unavailable when the project has no monitoring profile', async () => {
    const scanner = createAwsCloudScanner({
      resolveProfile: () => {
        throw new MonitoringProfileRequiredError('p1', null, 'not_designated');
      },
    });
    expect(scanner.category).toBe('cloud');
    expect(scanner.scanner).toBe('aws');
    await expect(scanner.run({ projectId: 'p1', ref: 'cloud' })).resolves.toEqual({
      findings: [],
      unavailable: NO_AWS_PROFILE_MESSAGE,
    });
  });

  it('keeps running other checks when one is denied, naming the missing action', async () => {
    const h = harness({
      'iam:GetCredentialReport': () => {
        throw awsError('AccessDenied');
      },
      'ec2:GetEbsEncryptionByDefault': () => ({ EbsEncryptionByDefault: false }),
    });
    const result = await h.run();
    expect(result.notEvaluated).toEqual(
      [
        'aws.iam.root-mfa',
        'aws.iam.root-access-keys',
        'aws.iam.user-console-no-mfa',
        'aws.iam.access-key-stale',
      ].map((ruleId) => ({ ruleId, reason: 'access denied: iam:GetCredentialReport' })),
    );
    expect(result.findings.map((f) => f.ruleId)).toEqual(['aws.ec2.ebs-default-encryption-off']);
    // The credential report is generated once and shared by the four rules.
    expect(h.calls.filter((c) => c.op === 'iam:GenerateCredentialReport')).toHaveLength(1);
  });

  it('visits exactly the scope regions and queries IAM once', async () => {
    const h = harness();
    await h.run({ regions: ['eu-west-1', 'ap-southeast-2'] });
    const ec2Regions = new Set(
      h.calls.filter((c) => c.op === 'ec2:GetEbsEncryptionByDefault').map((c) => c.region),
    );
    expect([...ec2Regions].sort()).toEqual(['ap-southeast-2', 'eu-west-1']);
    expect(h.calls.filter((c) => c.op === 'iam:GetAccountPasswordPolicy')).toHaveLength(1);
    expect(h.calls.filter((c) => c.op === 's3control:GetPublicAccessBlock')).toHaveLength(1);
  });

  it('falls back to the profile region when no scope names one', async () => {
    const h = harness();
    await h.run({ checks: [byId('aws.guardduty.disabled')], regions: [] });
    expect(h.calls.map((c) => c.region)).toEqual(['us-east-1', 'us-east-1']);
  });

  it('reports a region it cannot reach and still checks the others', async () => {
    const h = harness({
      'ec2:GetEbsEncryptionByDefault': (_input, region) => {
        if (region === 'me-south-1') throw awsError('AuthFailure');
        return { EbsEncryptionByDefault: false };
      },
    });
    const result = await h.run({
      checks: [byId('aws.ec2.ebs-default-encryption-off')],
      regions: ['eu-west-1', 'me-south-1'],
    });
    expect(result.findings.map((f) => f.resource)).toEqual([`${ACCOUNT}/eu-west-1`]);
    expect(result.notEvaluated).toEqual([
      {
        ruleId: 'aws.ec2.ebs-default-encryption-off',
        reason: 'region not available: ec2:GetEbsEncryptionByDefault in me-south-1 (AuthFailure)',
      },
    ]);
  });

  it('turns a throttle that outlived the SDK retries into not evaluated, not a failed scan', async () => {
    const result = await harness({
      'kms:ListKeys': () => {
        throw awsError('ThrottlingException');
      },
    }).run({ checks: [byId('aws.kms.key-rotation-off')] });
    expect(result.notEvaluated).toEqual([
      {
        ruleId: 'aws.kms.key-rotation-off',
        reason: 'error: kms:ListKeys in eu-west-1 (ThrottlingException)',
      },
    ]);
  });

  it('marks a capped listing partial so findings past the cap are not swept', async () => {
    const snapshots = Array.from({ length: MAX_ITEMS_PER_REGION + 1 }, (_, i) => ({
      SnapshotId: `snap-${i}`,
    }));
    const result = await harness({
      'ec2:DescribeSnapshots': () => ({ Snapshots: snapshots }),
    }).run({ checks: [byId('aws.ec2.ebs-snapshot-public')] });
    expect(result.findings).toHaveLength(MAX_ITEMS_PER_REGION);
    expect(result.notEvaluated?.[0].reason).toMatch(/^partial: /);
  });

  it('polls until the credential report is ready', async () => {
    let n = 0;
    const h = harness({
      'iam:GenerateCredentialReport': () => ({ State: ++n < 3 ? 'STARTED' : 'COMPLETE' }),
    });
    const result = await h.run({ checks: [byId('aws.iam.root-mfa')] });
    expect(result.notEvaluated).toBeUndefined();
    expect(h.sleep).toHaveBeenCalledTimes(2);
  });

  it('fails the scan when the account cannot be identified', async () => {
    const scanner = createAwsCloudScanner({
      resolveProfile: () => 'monitor',
      scopeRegions: () => ['eu-west-1'],
      profileRegion: () => 'us-east-1',
      identity: async () => {
        throw awsError('ExpiredToken');
      },
    });
    await expect(scanner.run({ projectId: 'p1', ref: 'cloud' })).rejects.toThrow();
  });

  it('a denied rule keeps its open findings through the store sweep', async () => {
    const db = new Database(':memory:');
    db.exec(SECURITY_SCAN_SCHEMA);
    const store = createScanFindingsStore(db);
    const record = (result: ScanRunResult, at: number) =>
      store.recordRun({
        projectId: 'p1',
        scanner: 'aws',
        category: 'cloud',
        startedAt: at,
        finishedAt: at,
        result,
      });
    const checks = [byId('aws.iam.root-mfa'), byId('aws.kms.key-rotation-off')];
    const failing: World = {
      'iam:GetCredentialReport': () => ({
        Content: Buffer.from(reportCsv([{ ...cleanRoot, mfa_active: 'false' }])),
      }),
      'kms:GetKeyRotationStatus': () => ({ KeyRotationEnabled: false }),
    };
    record(await harness(failing).run({ checks }), 1000);
    expect(store.listFindings('p1', { status: 'open' })).toHaveLength(2);

    // IAM access is lost and the KMS key gets rotation: the root finding must
    // stay open, the KMS one is fixed.
    const second = await harness({
      'iam:GenerateCredentialReport': () => {
        throw awsError('AccessDenied');
      },
    }).run({ checks });
    const summary = record(second, 2000);
    expect(summary.fixed).toBe(1);
    const status = Object.fromEntries(store.listFindings('p1').map((f) => [f.rule_id, f.status]));
    expect(status).toEqual({ 'aws.iam.root-mfa': 'open', 'aws.kms.key-rotation-off': 'fixed' });
    expect(summary.run.not_evaluated).toEqual([
      { ruleId: 'aws.iam.root-mfa', reason: 'access denied: iam:GenerateCredentialReport' },
    ]);
  });
});

describe('check helpers', () => {
  it('parses the credential report CSV', () => {
    const rows = parseCredentialReport(reportCsv([cleanRoot, cleanUser]));
    expect(rows[1]).toMatchObject({ user: 'alice', mfa_active: 'true' });
  });

  it('maps admin ports to CIS 5.2/5.3 and database ports to SOC 2 only', async () => {
    expect(
      exposedPorts({
        IpProtocol: 'tcp',
        FromPort: 0,
        ToPort: 65535,
        IpRanges: [{ CidrIp: '0.0.0.0/0' }],
      }),
    ).toMatchObject({ labels: ['all ports'], admin: true });
    expect(
      exposedPorts({
        IpProtocol: 'udp',
        FromPort: 22,
        ToPort: 22,
        IpRanges: [{ CidrIp: '0.0.0.0/0' }],
      }).labels,
    ).toEqual([]);
    expect(exposedPorts({ IpProtocol: '-1', Ipv6Ranges: [{ CidrIpv6: '::/0' }] })).toMatchObject({
      admin: true,
      v6: true,
    });

    const db = await harness({
      'ec2:DescribeSecurityGroups': () => ({
        SecurityGroups: [
          {
            GroupId: 'sg-1',
            IpPermissions: [
              {
                IpProtocol: 'tcp',
                FromPort: 3306,
                ToPort: 3306,
                IpRanges: [{ CidrIp: '0.0.0.0/0' }],
              },
            ],
          },
        ],
      }),
    }).run({ checks: [byId('aws.ec2.security-group-open-ports')] });
    expect(db.findings[0].controls).toEqual(['SOC2-CC6.6']);

    const ssh = await harness({
      'ec2:DescribeSecurityGroups': () => ({
        SecurityGroups: [
          {
            GroupId: 'sg-2',
            IpPermissions: [
              { IpProtocol: 'tcp', FromPort: 22, ToPort: 22, IpRanges: [{ CidrIp: '0.0.0.0/0' }] },
            ],
          },
        ],
      }),
    }).run({ checks: [byId('aws.ec2.security-group-open-ports')] });
    expect(ssh.findings[0].controls).toEqual(['CIS-AWS-5.2', 'SOC2-CC6.6']);
  });

  it('reports an absent password policy with both CIS ids', async () => {
    const result = await harness({
      'iam:GetAccountPasswordPolicy': () => {
        throw awsError('NoSuchEntityException');
      },
    }).run({ checks: [passwordPolicyCheck] });
    expect(result.findings[0].title).toContain('has no IAM password policy');
    expect(result.findings[0].controls).toEqual(['CIS-AWS-1.8', 'CIS-AWS-1.9', 'SOC2-CC6.1']);
  });

  it('flags a key unused for 90 days with CIS 1.12', async () => {
    const result = await harness({
      'iam:GetCredentialReport': () => ({
        Content: Buffer.from(
          reportCsv([
            cleanRoot,
            {
              ...cleanUser,
              access_key_1_last_rotated: daysAgo(30),
              access_key_2_active: 'true',
              access_key_2_last_rotated: daysAgo(120),
              access_key_2_last_used_date: 'N/A',
            },
          ]),
        ),
      }),
    }).run({ checks: [accessKeyAgeCheck] });
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0].title).toContain('Access key 2 of IAM user alice is unused');
    expect(result.findings[0].controls).toEqual(['CIS-AWS-1.14', 'CIS-AWS-1.12', 'SOC2-CC6.1']);
  });

  it('reads a bucket without a listed region through GetBucketLocation', async () => {
    const h = harness({
      ...publicBucketWorld,
      's3:ListBuckets': () => ({ Buckets: [{ Name: 'old-bucket' }] }),
      's3:GetBucketAcl': () => ({
        Grants: [
          {
            Grantee: { Type: 'Group', URI: 'http://acs.amazonaws.com/groups/global/AllUsers' },
            Permission: 'READ',
          },
        ],
      }),
    });
    const result = await h.run({ checks: [byId('aws.s3.bucket-public')] });
    expect(result.findings[0].title).toBe('S3 bucket old-bucket (eu-west-1) is public via its ACL');
    expect(h.calls.find((c) => c.op === 's3:GetBucketAcl')?.region).toBe('eu-west-1');
  });
});

describe('credential report parsing', () => {
  it('reads a quoted user name containing a comma without shifting columns', async () => {
    const odd = {
      ...cleanUser,
      user: 'ops,"lead"',
      arn: `arn:aws:iam::${ACCOUNT}:user/ops,"lead"`,
      mfa_active: 'false',
    };
    const rows = parseCredentialReport(reportCsv([cleanRoot, odd]));
    expect(rows[1]).toMatchObject({
      user: 'ops,"lead"',
      password_enabled: 'true',
      mfa_active: 'false',
    });

    const result = await harness({
      'iam:GetCredentialReport': () => ({ Content: Buffer.from(reportCsv([cleanRoot, odd])) }),
    }).run({ checks: [byId('aws.iam.user-console-no-mfa')] });
    expect(result.findings.map((f) => f.resource)).toEqual([odd.arn]);
  });

  it('marks the report rules not evaluated when a column is missing', async () => {
    const result = await harness({
      'iam:GetCredentialReport': () => ({ Content: Buffer.from('user,arn\n<root_account>,x') }),
    }).run({ checks: [byId('aws.iam.user-console-no-mfa'), byId('aws.iam.root-mfa')] });
    expect(result.findings).toEqual([]);
    expect(result.notEvaluated?.map((n) => n.ruleId).sort()).toEqual([
      'aws.iam.root-mfa',
      'aws.iam.user-console-no-mfa',
    ]);
    expect(result.notEvaluated?.[0].reason).toContain('CredentialReportFormatError');
  });

  it('rejects a row whose field count does not match the header', () => {
    expect(() => parseCredentialReport(`${REPORT_COLUMNS.join(',')}\nalice,arn`)).toThrow(
      /2 fields/,
    );
  });
});

describe('S3 bucket check with an unreadable account setting', () => {
  it('asserts no public bucket when only the account Block Public Access read is denied', async () => {
    const h = harness({
      's3control:GetPublicAccessBlock': () => {
        throw awsError('AccessDenied');
      },
      's3:GetBucketPolicyStatus': () => ({ PolicyStatus: { IsPublic: true } }),
    });
    const result = await h.run({ checks: [byId('aws.s3.bucket-public')] });
    expect(result.findings).toEqual([]);
    expect(result.notEvaluated).toEqual([
      { ruleId: 'aws.s3.bucket-public', reason: 'access denied: s3:GetAccountPublicAccessBlock' },
    ]);
    expect(h.calls.some((c) => c.op.startsWith('s3:'))).toBe(false);
  });
});

describe('password reuse threshold', () => {
  it.each([
    [1, true],
    [23, true],
    [24, false],
  ])('PasswordReusePrevention=%i reports a finding: %s', async (reuse, flagged) => {
    const result = await harness({
      'iam:GetAccountPasswordPolicy': () => ({
        PasswordPolicy: { MinimumPasswordLength: 14, PasswordReusePrevention: reuse },
      }),
    }).run({ checks: [passwordPolicyCheck] });
    expect(result.findings).toHaveLength(flagged ? 1 : 0);
    if (flagged) expect(result.findings[0].controls).toEqual(['CIS-AWS-1.9', 'SOC2-CC6.1']);
  });
});

describe('sweep coverage', () => {
  const ebsOff: World = {
    'ec2:GetEbsEncryptionByDefault': () => ({ EbsEncryptionByDefault: false }),
  };
  const checks = [byId('aws.ec2.ebs-default-encryption-off'), byId('aws.iam.root-mfa')];
  const rootNoMfa: World = {
    'iam:GetCredentialReport': () => ({
      Content: Buffer.from(reportCsv([{ ...cleanRoot, mfa_active: 'false' }])),
    }),
  };

  function setup() {
    const db = new Database(':memory:');
    db.exec(SECURITY_SCAN_SCHEMA);
    const store = createScanFindingsStore(db);
    let at = 0;
    const record = (result: ScanRunResult) =>
      store.recordRun({
        projectId: 'p1',
        scanner: 'aws',
        category: 'cloud',
        startedAt: ++at,
        finishedAt: at,
        result,
      });
    return { store, record };
  }

  it('reports the account-wide scope and every region it visited', async () => {
    const result = await harness().run({ checks, regions: ['eu-west-1', 'us-west-2'] });
    expect(result.coveredScopes).toEqual([
      `${ACCOUNT}/global`,
      `${ACCOUNT}/eu-west-1`,
      `${ACCOUNT}/us-west-2`,
    ]);
  });

  it('leaves a finding in a region dropped from scope open, and still sweeps scanned regions', async () => {
    const { store, record } = setup();
    record(await harness(ebsOff).run({ checks, regions: ['eu-west-1', 'us-east-1'] }));
    expect(store.listFindings('p1', { status: 'open' })).toHaveLength(2);

    // eu-west-1 leaves the scope; us-east-1 gets fixed.
    const summary = record(await harness().run({ checks, regions: ['us-east-1'] }));
    expect(summary.fixed).toBe(1);
    const status = Object.fromEntries(store.listFindings('p1').map((f) => [f.resource, f.status]));
    expect(status).toEqual({
      [`${ACCOUNT}/eu-west-1`]: 'open',
      [`${ACCOUNT}/us-east-1`]: 'fixed',
    });
  });

  it("leaves another account's findings open after the profile switches accounts", async () => {
    const { store, record } = setup();
    record(await harness({ ...ebsOff, ...rootNoMfa }).run({ checks }));
    expect(store.listFindings('p1', { status: 'open' })).toHaveLength(2);

    const other = createAwsCloudScanner({
      resolveProfile: () => 'monitor',
      scopeRegions: () => ['eu-west-1'],
      profileRegion: () => 'us-east-1',
      identity: async () => ({ accountId: '999988887777', partition: 'aws' }),
      clients: () =>
        ({
          iam: () => ({
            send: async (cmd: { constructor: { name: string } }) =>
              cmd.constructor.name === 'GenerateCredentialReportCommand'
                ? { State: 'COMPLETE' }
                : { Content: Buffer.from(reportCsv([cleanRoot])) },
          }),
          ec2: () => ({ send: async () => ({ EbsEncryptionByDefault: true }) }),
        }) as unknown as CloudClients,
      checks,
      sleep: async () => {},
      now: () => NOW,
    });
    const summary = record(await other.run({ projectId: 'p1', ref: 'cloud' }));
    expect(summary.fixed).toBe(0);
    expect(store.listFindings('p1', { status: 'open' })).toHaveLength(2);
  });
});

describe('CloudTrail validation scope', () => {
  const homeTrail = {
    Name: 'org',
    TrailARN: `arn:aws:cloudtrail:us-east-1:${ACCOUNT}:trail/org`,
    HomeRegion: 'us-east-1',
    IsMultiRegionTrail: true,
    LogFileValidationEnabled: true,
  };
  const euTrail = {
    Name: 'eu-only',
    TrailARN: `arn:aws:cloudtrail:eu-west-1:${ACCOUNT}:trail/eu-only`,
    HomeRegion: 'eu-west-1',
    IsMultiRegionTrail: false,
    LogFileValidationEnabled: false,
  };
  // DescribeTrails returns multi-region trails everywhere and a single-region
  // trail only in its own region.
  const world: World = {
    'cloudtrail:DescribeTrails': (_input, region) => ({
      trailList: region === 'eu-west-1' ? [homeTrail, euTrail] : [homeTrail],
    }),
  };
  const checks = [byId('aws.cloudtrail.log-validation-off')];

  it('scopes a single-region trail to its region', async () => {
    const result = await harness(world).run({ checks, regions: ['eu-west-1'] });
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0].scope).toBe(`${ACCOUNT}/eu-west-1`);
  });

  it('leaves the finding open when the trail region leaves scope', async () => {
    const db = new Database(':memory:');
    db.exec(SECURITY_SCAN_SCHEMA);
    const store = createScanFindingsStore(db);
    const record = (result: ScanRunResult, at: number) =>
      store.recordRun({
        projectId: 'p1',
        scanner: 'aws',
        category: 'cloud',
        startedAt: at,
        finishedAt: at,
        result,
      });
    record(await harness(world).run({ checks, regions: ['eu-west-1', 'us-east-1'] }), 1);
    expect(store.listFindings('p1', { status: 'open' })).toHaveLength(1);

    const second = record(await harness(world).run({ checks, regions: ['us-east-1'] }), 2);
    expect(second.fixed).toBe(0);
    expect(store.listFindings('p1', { status: 'open' }).map((f) => f.resource)).toEqual([
      euTrail.TrailARN,
    ]);
  });

  it('keeps a multi-region trail account-wide', async () => {
    const result = await harness({
      'cloudtrail:DescribeTrails': () => ({
        trailList: [{ ...homeTrail, LogFileValidationEnabled: false }],
      }),
    }).run({ checks, regions: ['eu-west-1'] });
    expect(result.findings[0].scope).toBe(`${ACCOUNT}/global`);
  });

  it('does not judge a single-region trail in an out-of-scope home region', async () => {
    const result = await harness({
      'cloudtrail:DescribeTrails': (_input, region) => ({
        trailList:
          region === 'us-east-1'
            ? [
                {
                  ...euTrail,
                  HomeRegion: 'us-east-1',
                  TrailARN: 'arn:aws:cloudtrail:us-east-1:1:trail/x',
                },
              ]
            : [],
      }),
    }).run({ checks, regions: ['eu-west-1'] });
    expect(result.findings).toEqual([]);
  });
});

describe('unusable credential reports', () => {
  const reportChecks = [
    'aws.iam.root-mfa',
    'aws.iam.root-access-keys',
    'aws.iam.user-console-no-mfa',
    'aws.iam.access-key-stale',
  ];

  it.each([
    ['missing Content', () => ({})],
    ['empty Content', () => ({ Content: Buffer.from('') })],
    ['header only, no root row', () => ({ Content: Buffer.from(REPORT_COLUMNS.join(',')) })],
  ])('%s marks every report rule not evaluated', async (_label, handler) => {
    const result = await harness({ 'iam:GetCredentialReport': handler }).run({
      checks: reportChecks.map(byId),
    });
    expect(result.findings).toEqual([]);
    expect(result.notEvaluated?.map((n) => n.ruleId)).toEqual(reportChecks);
    for (const n of result.notEvaluated ?? []) {
      expect(n.reason).toMatch(/^error: iam:GetCredentialReport \(CredentialReportFormatError\)$/);
    }
  });

  it('keeps existing findings open when a later report comes back empty', async () => {
    const db = new Database(':memory:');
    db.exec(SECURITY_SCAN_SCHEMA);
    const store = createScanFindingsStore(db);
    const record = (result: ScanRunResult, at: number) =>
      store.recordRun({
        projectId: 'p1',
        scanner: 'aws',
        category: 'cloud',
        startedAt: at,
        finishedAt: at,
        result,
      });
    const checks = reportChecks.map(byId);
    const bad = {
      ...cleanRoot,
      mfa_active: 'false',
      access_key_1_active: 'true',
    };
    const user = { ...cleanUser, mfa_active: 'false', access_key_1_last_rotated: daysAgo(200) };
    record(
      await harness({
        'iam:GetCredentialReport': () => ({ Content: Buffer.from(reportCsv([bad, user])) }),
      }).run({ checks }),
      1,
    );
    expect(store.listFindings('p1', { status: 'open' })).toHaveLength(4);

    const second = record(
      await harness({ 'iam:GetCredentialReport': () => ({}) }).run({ checks }),
      2,
    );
    expect(second.fixed).toBe(0);
    expect(store.listFindings('p1', { status: 'open' })).toHaveLength(4);
  });
});

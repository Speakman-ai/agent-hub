/**
 * The AWS side of the database service: the shared instance, temporary copies of it
 * made from its backups, its admin password and the bucket of last backups.
 *
 * The shared instance is only ever looked at and read from. {@link copyId} names every
 * instance that may be changed or deleted, and the Hub's AWS role ends at that name
 * too (`ops/terraform/production-database.tf`).
 */
import {
  DeleteDBInstanceCommand,
  DescribeDBInstancesCommand,
  ModifyDBInstanceCommand,
  RDSClient,
  RestoreDBInstanceToPointInTimeCommand,
  type DBInstance,
} from '@aws-sdk/client-rds';
import { DeleteObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { Upload } from '@aws-sdk/lib-storage';
import type { Readable } from 'stream';
import { assertLiveHub } from '../second-hub.js';
import type { ProductionDatabaseService } from './production-database-settings.js';

export interface InstanceStatus {
  /** It can be connected to and has no change under way. */
  available: boolean;
  status: string;
  host: string | null;
  port: number;
  latestRestorableAt: number | null;
}

export interface DatabaseCloud {
  live(): Promise<InstanceStatus>;
  admin(): Promise<{ user: string; password: string }>;
  /** Restore the whole instance, as it was at `at`, to a new one. Null: the newest there is. */
  createCopy(id: string, at: number | null): Promise<void>;
  /** Null when it does not exist. */
  describeCopy(id: string): Promise<InstanceStatus | null>;
  setCopyPassword(id: string, password: string): Promise<void>;
  deleteCopy(id: string): Promise<void>;
  putBackup(key: string, content: Readable): Promise<void>;
  deleteBackup(key: string): Promise<void>;
}

const copyPrefix = (instance: string): string => `${instance}-restore-`;

/** RDS takes at most 63 characters. */
export const copyId = (instance: string, id: string): string =>
  `${copyPrefix(instance)}${id.replace(/-/g, '').slice(0, 12)}`;

const named = (err: unknown, name: string): boolean => (err as { name?: string })?.name === name;

const statusOf = (i: DBInstance): InstanceStatus => ({
  available:
    i.DBInstanceStatus === 'available' && Object.keys(i.PendingModifiedValues ?? {}).length === 0,
  status: i.DBInstanceStatus ?? 'unknown',
  host: i.Endpoint?.Address ?? null,
  port: i.Endpoint?.Port ?? 5432,
  latestRestorableAt: i.LatestRestorableTime?.getTime() ?? null,
});

export interface DatabaseCloudClients {
  rds: Pick<RDSClient, 'send'>;
  secrets: Pick<SecretsManagerClient, 'send'>;
  s3: S3Client;
}

export function awsDatabaseCloud(
  service: ProductionDatabaseService,
  clients?: DatabaseCloudClients,
): DatabaseCloud {
  assertLiveHub('The database service');
  const { region, instance } = service;
  const { rds, secrets, s3 } = clients ?? {
    rds: new RDSClient({ region }),
    secrets: new SecretsManagerClient({ region }),
    s3: new S3Client({ region }),
  };

  async function describe(id: string): Promise<InstanceStatus | null> {
    try {
      const res = await rds.send(new DescribeDBInstancesCommand({ DBInstanceIdentifier: id }));
      const found = res.DBInstances?.[0];
      return found ? statusOf(found) : null;
    } catch (err) {
      if (named(err, 'DBInstanceNotFoundFault')) return null;
      throw err;
    }
  }

  function onlyACopy(id: string): string {
    if (!id.startsWith(copyPrefix(instance))) throw new Error(`${id} is not a temporary copy`);
    return id;
  }

  return {
    async live() {
      const status = await describe(instance);
      if (!status) throw new Error(`the database instance ${instance} does not exist`);
      return status;
    },

    async admin() {
      const res = await secrets.send(
        new GetSecretValueCommand({ SecretId: service.adminSecretArn }),
      );
      const { username, password } = JSON.parse(res.SecretString ?? '{}') as Record<
        string,
        unknown
      >;
      if (typeof username !== 'string' || typeof password !== 'string') {
        throw new Error('the admin secret of the database service has no username and password');
      }
      return { user: username, password };
    },

    async createCopy(id, at) {
      try {
        await rds.send(
          new RestoreDBInstanceToPointInTimeCommand({
            SourceDBInstanceIdentifier: instance,
            TargetDBInstanceIdentifier: onlyACopy(id),
            ...(at === null ? { UseLatestRestorableTime: true } : { RestoreTime: new Date(at) }),
            // Left out, RDS takes the VPC's default groups, which are open to others.
            DBSubnetGroupName: service.subnetGroup,
            VpcSecurityGroupIds: [service.securityGroup],
            DBParameterGroupName: service.parameterGroup,
            PubliclyAccessible: false,
            MultiAZ: false,
            // No backups of a copy of a backup.
            BackupRetentionPeriod: 0,
            DeletionProtection: false,
            Tags: [{ Key: 'Purpose', Value: 'agent-hub-temporary-restore' }],
          }),
        );
      } catch (err) {
        // Asked for before a restart that lost the answer.
        if (!named(err, 'DBInstanceAlreadyExistsFault')) throw err;
      }
    },

    describeCopy: (id) => describe(onlyACopy(id)),

    async setCopyPassword(id, password) {
      await rds.send(
        new ModifyDBInstanceCommand({
          DBInstanceIdentifier: onlyACopy(id),
          MasterUserPassword: password,
          ApplyImmediately: true,
        }),
      );
    },

    async deleteCopy(id) {
      try {
        await rds.send(
          new DeleteDBInstanceCommand({
            DBInstanceIdentifier: onlyACopy(id),
            SkipFinalSnapshot: true,
            DeleteAutomatedBackups: true,
          }),
        );
      } catch (err) {
        if (named(err, 'DBInstanceNotFoundFault')) return;
        // Not deletable yet, or being deleted already: the next round looks again.
        if (!named(err, 'InvalidDBInstanceStateFault')) throw err;
      }
    },

    async putBackup(key, content) {
      const upload = new Upload({
        client: s3,
        params: {
          Bucket: service.backupBucket,
          Key: key,
          Body: content,
          ContentType: 'application/octet-stream',
        },
      });
      await upload.done();
    },

    async deleteBackup(key) {
      await s3.send(new DeleteObjectCommand({ Bucket: service.backupBucket, Key: key }));
    },
  };
}

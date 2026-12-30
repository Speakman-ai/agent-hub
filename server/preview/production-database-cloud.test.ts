/** What is sent to AWS and to PostgreSQL's tools. Both are mocks. */
import '../test/setup.js';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { describe, expect, it, vi } from 'vitest';
import {
  awsDatabaseCloud,
  copyId,
  type DatabaseCloudClients,
} from './production-database-cloud.js';
import { createDatabaseServer, type AppDatabaseAddress } from './production-database-server.js';
import {
  LOGIN_CONNECTIONS,
  createDatabase,
  createRoles,
  dropDatabase,
  scramVerifier,
} from './production-database-sql.js';

const service = {
  instance: 'hub-production-db',
  region: 'us-east-2',
  adminSecretArn: 'arn:secret',
  subnetGroup: 'group',
  securityGroup: 'sg-1',
  parameterGroup: 'params',
  backupBucket: 'backups',
  maxApps: 3,
  appStorageBytes: 1,
  retentionDays: 14,
  finalBackupDays: 30,
};
const ID = copyId(service.instance, '01234567-89ab-cdef-0123-456789abcdef');

function cloudWith(answer: (name: string, input: Record<string, unknown>) => unknown) {
  const sent: Array<{ name: string; input: Record<string, unknown> }> = [];
  const send = vi.fn(async (command: { constructor: { name: string }; input: never }) => {
    const { name } = command.constructor;
    sent.push({ name, input: command.input });
    return answer(name, command.input);
  });
  const cloud = awsDatabaseCloud(service, {
    rds: { send },
    secrets: { send },
    s3: { send },
  } as unknown as DatabaseCloudClients);
  return { cloud, sent };
}
const error = (name: string) => Object.assign(new Error(name), { name });

describe('AWS', () => {
  it('restores into the private network, never with a default of RDS', async () => {
    const { cloud, sent } = cloudWith(() => ({}));
    const at = Date.parse('2026-12-30T14:05:09Z');
    await cloud.createCopy(ID, at);
    await cloud.createCopy(ID, null);
    expect(sent[0]!.input).toMatchObject({
      SourceDBInstanceIdentifier: 'hub-production-db',
      TargetDBInstanceIdentifier: 'hub-production-db-restore-0123456789ab',
      RestoreTime: new Date(at),
      DBSubnetGroupName: 'group',
      VpcSecurityGroupIds: ['sg-1'],
      DBParameterGroupName: 'params',
      PubliclyAccessible: false,
      BackupRetentionPeriod: 0,
    });
    expect(sent[1]!.input).toMatchObject({ UseLatestRestorableTime: true });
    expect(sent[1]!.input).not.toHaveProperty('RestoreTime');
  });

  it('refuses to change or delete anything but a temporary copy', async () => {
    const { cloud, sent } = cloudWith(() => ({}));
    for (const id of ['hub-production-db', 'other', 'hub-production-db-2']) {
      await expect(cloud.deleteCopy(id)).rejects.toThrow(/not a temporary copy/);
      await expect(cloud.setCopyPassword(id, 'x')).rejects.toThrow(/not a temporary copy/);
    }
    expect(sent).toEqual([]);
  });

  it('can be asked twice for the same copy, and twice to delete it', async () => {
    const { cloud } = cloudWith((name) => {
      throw error(
        name.startsWith('Restore') ? 'DBInstanceAlreadyExistsFault' : 'DBInstanceNotFoundFault',
      );
    });
    await cloud.createCopy(ID, null);
    await cloud.deleteCopy(ID);
    expect(await cloud.describeCopy(ID)).toBeNull();
  });

  it('does not take an instance for ready while its password is being changed', async () => {
    const { cloud } = cloudWith(() => ({
      DBInstances: [
        {
          DBInstanceStatus: 'available',
          PendingModifiedValues: { MasterUserPassword: '****' },
          Endpoint: { Address: 'h', Port: 5432 },
        },
      ],
    }));
    expect((await cloud.describeCopy(ID))!.available).toBe(false);
  });
});

const at = (over: Partial<AppDatabaseAddress> = {}): AppDatabaseAddress => ({
  ...{ host: 'db.example', port: 5432, database: 'app_0123456789ab' },
  ...{ user: 'app_0123456789ab_a', password: 'pass-word', role: 'app_0123456789ab' },
  ...over,
});

/** Stands in for `spawn`: each tool ends as `exits` says. */
function tools(exits: Record<string, { code: number; stderr?: string }>) {
  const calls: Array<{ tool: string; args: string[]; env: NodeJS.ProcessEnv }> = [];
  const run = vi.fn((tool: string, args: string[], opts: { env: NodeJS.ProcessEnv }) => {
    calls.push({ tool, args, env: opts.env });
    const child = Object.assign(new EventEmitter(), {
      ...{ stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() },
      kill: vi.fn(),
    });
    child.stdin.resume();
    setImmediate(() => {
      const { code, stderr } = exits[tool]!;
      if (stderr) child.stderr.write(stderr);
      child.stdout.end('data');
      setImmediate(() => child.emit('close', code, null));
    });
    return child;
  });
  return { calls, server: createDatabaseServer(run as never) };
}

describe("PostgreSQL's tools", () => {
  it('run as the app, check the certificate and get no password as an argument', async () => {
    const { calls, server } = tools({ pg_dump: { code: 0 }, pg_restore: { code: 0 } });
    await server.copy(at(), at({ host: 'other.example' }));
    expect(calls.map((c) => c.tool)).toEqual(['pg_dump', 'pg_restore']);
    for (const { args, env } of calls) {
      expect(args).toContain('--role=app_0123456789ab');
      expect(args.join(' ')).not.toContain('pass-word');
      expect(env).toMatchObject({ PGSSLMODE: 'verify-full', PGPASSWORD: 'pass-word' });
      // The Hub's own settings and keys stay with the Hub.
      expect(Object.keys(env).filter((k) => !/^PG|^PATH$/.test(k))).toEqual([]);
    }
    expect(calls[1]!.args).toContain('--exit-on-error');
  });

  it('say why they failed, without the password', async () => {
    const { server } = tools({
      pg_dump: { code: 0 },
      pg_restore: { code: 1, stderr: 'error: bad pass-word here' },
    });
    await expect(server.copy(at(), at())).rejects.toThrow(
      'pg_restore ended with exit code 1: error: bad *** here',
    );
  });

  it('a backup that broke off fails its stream, so it is not kept as a whole one', async () => {
    const { server } = tools({ pg_dump: { code: 1, stderr: 'connection lost' } });
    const read = async () => {
      for await (const _ of server.dump(at()));
    };
    await expect(read()).rejects.toThrow(/connection lost/);
    const whole = tools({ pg_dump: { code: 0 } }).server.dump(at());
    let text = '';
    for await (const chunk of whole) text += String(chunk);
    expect(text).toBe('data');
  });
});

describe('statements', () => {
  const session = () => {
    const log: string[] = [];
    return { log, query: async (text: string) => (log.push(text), []) };
  };

  it('take no name but one made here', async () => {
    const sql = session();
    for (const name of ['postgres', 'app_x"; DROP ROLE admin; --', 'APP_0123456789ab', '']) {
      await expect(dropDatabase(sql, name)).rejects.toThrow(/not an app database/);
    }
    expect(sql.log).toEqual([]);
  });

  it('open a database only after the default rights are gone', async () => {
    const sql = session();
    await createDatabase(sql, 'app_0123456789ab', 'app_0123456789ab');
    const order = ['ALLOW_CONNECTIONS false', 'FROM PUBLIC', 'ALLOW_CONNECTIONS true'].map((s) =>
      sql.log.findIndex((l) => l.includes(s)),
    );
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(order).not.toContain(-1);
  });

  it('limit each login', async () => {
    const sql = session();
    await createRoles(sql, 'app_0123456789ab', 'pw');
    for (const login of ['app_0123456789ab_a', 'app_0123456789ab_b']) {
      expect(sql.log).toContain(
        `CREATE ROLE "${login}" NOLOGIN NOCREATEDB NOCREATEROLE CONNECTION LIMIT ${LOGIN_CONNECTIONS} IN ROLE "app_0123456789ab"`,
      );
      expect(sql.log).toContain(`ALTER ROLE "${login}" SET statement_timeout TO '60s'`);
    }
  });

  it('hold the verifier PostgreSQL itself would store', () => {
    // The user's half of the example in RFC 7677, whose password is "pencil".
    expect(scramVerifier('pencil', Buffer.from('W22ZaJ0SNY7soEsUEjb6gQ==', 'base64'))).toBe(
      'SCRAM-SHA-256$4096:W22ZaJ0SNY7soEsUEjb6gQ==$WG5d8oPm3OtcPnkdi4Uo7BkeZkBFzpcXkuLmtbsT4qY=:wfPLwcE6nTWhTAmQ7tl2KeoiWGPlZqQxSrmfPwDl2dU=',
    );
  });
});

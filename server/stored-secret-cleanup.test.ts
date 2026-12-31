import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import path from 'path';
import { gunzipSync } from 'zlib';
import Database from 'better-sqlite3';
import './test/setup.js';
import config from './config.js';
import { getDb, type DbHandle } from './db.js';
import { encodeStepLog } from './finalize/finalize-log-store.js';
import { getRunnerJobLogsDb } from './finalize/runner-logs-db.js';
vi.mock('./org-databases.js', { spy: true });
import * as orgDatabases from './org-databases.js';
import { getOrgsDb, initOrgsDb } from './orgs.js';
import { maskStoredCommands, runStoredSecretCleanup } from './stored-secret-cleanup.js';

const GH = 'fake-gh-token-0001';
const EXPO = 'fake-expo"token\\0002';
const COMMAND =
  'failed to start job container finalize-r: Command failed: docker run -d --privileged ' +
  `--cgroupns=host --name finalize-r -e USER=runner -e GH_TOKEN=${GH} -e EXPO_TOKEN=${EXPO} ` +
  '-e COMPOSE_PROJECT_NAME=p img /usr/local/bin/runner-entrypoint.sh daemon\ndocker: no space left';
const CUT = COMMAND.slice(0, COMMAND.indexOf(EXPO) + 9);
const LOG_KEY = 'finalize-logs/r/1-a.json.gz';
const logFile = path.join(config.dataDir, 'artifacts', LOG_KEY);

const clean = (text: string): void => {
  for (const v of [GH, EXPO, JSON.stringify(EXPO).slice(1, -1), 'fake-expo']) {
    expect(text.includes(v)).toBe(false);
  }
};
const readLog = () => gunzipSync(readFileSync(logFile)).toString('utf8');
const contents = () =>
  getDb()
    .prepare("SELECT content, metadata FROM messages WHERE session_id = 'sc' ORDER BY id")
    .all() as {
    content: string;
    metadata: string | null;
  }[];

let lines: string[];

beforeEach(() => {
  initOrgsDb();
  lines = [];
  for (const level of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation((...args) => void lines.push(args.join(' ')));
  }
  getOrgsDb().exec(
    'DROP TABLE IF EXISTS stored_secret_cleanup; DROP TABLE IF EXISTS stored_secret_cleanup_values; DELETE FROM runner_jobs',
  );
  getRunnerJobLogsDb().exec('DELETE FROM runner_job_logs');
  const db = getDb();
  db.pragma('foreign_keys = OFF');
  db.exec("DELETE FROM messages WHERE session_id = 'sc'; DELETE FROM finalize_run_steps");
  const add = db.prepare(
    "INSERT INTO messages (session_id, role, content, metadata) VALUES ('sc', ?, ?, ?)",
  );
  add.run('assistant', `The token ${GH} is in the log.`, null);
  add.run('system', `A step failed.\n[spawn-error] ${COMMAND}\nPlease fix it.`, null);
  add.run(
    'assistant',
    '{}',
    JSON.stringify({ out: JSON.stringify({ stderr: CUT }), n: 1, e: EXPO }),
  );
  add.run('user', 'docker run -e FOO=bar image does not work', null);
  db.prepare(
    `INSERT INTO finalize_run_steps
       (run_id, step_index, name, state, exit_code, log_storage_kind, log_key)
     VALUES ('r', 1, 'test', 'failed', -1, 'local', ?)`,
  ).run(LOG_KEY);
  mkdirSync(path.dirname(logFile), { recursive: true });
  const text = `[spawn-error] ${COMMAND}`;
  writeFileSync(
    logFile,
    encodeStepLog({ lines: [{ stream: 'stderr', text }], truncated: false, totalLines: 1 }),
  );
  getRunnerJobLogsDb()
    .prepare("INSERT INTO runner_job_logs VALUES ('j', 0, 1, 'stderr', ?, 1)")
    .run(`echo ${GH}`);
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(path.join(config.dataDir, 'artifacts', 'finalize-logs'), { recursive: true, force: true });
  getDb().exec("DELETE FROM messages WHERE session_id = 'sc'; DELETE FROM finalize_run_steps");
  getDb().pragma('foreign_keys = ON');
});

describe('runStoredSecretCleanup', () => {
  it('masks the commands and everything that repeats a value from one', async () => {
    await runStoredSecretCleanup(config);

    const rows = contents();
    clean(JSON.stringify(rows));
    expect(rows[0]!.content).toBe('The token *** is in the log.');
    expect(rows[1]!.content).toContain('-e GH_TOKEN=*** -e EXPO_TOKEN=***');
    expect(rows[1]!.content).toMatch(/docker: no space left\nPlease fix it\.$/);
    const metadata = JSON.parse(rows[2]!.metadata!) as { out: string; n: number; e: string };
    expect(metadata).toMatchObject({ n: 1, e: '***' });
    expect(JSON.parse(metadata.out).stderr).toMatch(/-e EXPO_TOKEN=\*\*\*$/);
    expect(rows[3]!.content).toBe('docker run -e FOO=bar image does not work');

    clean(readLog());
    expect(JSON.parse(readLog()).totalLines).toBe(1);
    clean(JSON.stringify(getRunnerJobLogsDb().prepare('SELECT data FROM runner_job_logs').all()));
  });

  it('logs numbers and no text', async () => {
    await runStoredSecretCleanup(config);
    const mine = lines.filter((l) => l.includes('[secret-cleanup]'));
    expect(mine).toEqual([
      '[secret-cleanup] 2 secret value(s) found in stored output, masked in ' +
        'messages: 3, runner_job_logs: 1, step logs: 1',
    ]);
    clean(lines.join('\n'));
  });

  it('changes nothing the second time', async () => {
    await runStoredSecretCleanup(config);
    const before = [JSON.stringify(contents()), readLog()];
    getOrgsDb().exec('DELETE FROM stored_secret_cleanup');
    lines.length = 0;
    await runStoredSecretCleanup(config);
    expect([JSON.stringify(contents()), readLog()]).toEqual(before);
    expect(lines.join('\n')).toContain('masked in nothing');
  });

  it('starts again after a step log could not be read, and not after one that is gone', async () => {
    writeFileSync(logFile, 'not gzip');
    await runStoredSecretCleanup(config);
    const done = () =>
      getOrgsDb().prepare('SELECT COUNT(*) FROM stored_secret_cleanup').pluck().get();
    expect(done()).toBe(0);
    rmSync(logFile);
    await runStoredSecretCleanup(config);
    expect(done()).toBe(1);
    expect(existsSync(logFile)).toBe(false);
  });

  describe('when a place that only repeats a value cannot be reached', () => {
    const kept = () =>
      getOrgsDb().prepare('SELECT value_enc FROM stored_secret_cleanup_values').pluck().all();
    const done = () =>
      getOrgsDb().prepare('SELECT COUNT(*) FROM stored_secret_cleanup').pluck().get();

    it('masks a step log that could not be read, on a later start', async () => {
      writeFileSync(logFile, 'not gzip');
      await runStoredSecretCleanup(config);
      // The command, the only source of the value, is masked by now.
      clean(JSON.stringify(contents()));
      expect(done()).toBe(0);
      expect(kept()).toHaveLength(2);
      clean(JSON.stringify(kept()));

      const text = `quoted ${EXPO} and ${GH}`;
      writeFileSync(
        logFile,
        encodeStepLog({ lines: [{ stream: 'stderr', text }], truncated: false, totalLines: 1 }),
      );
      await runStoredSecretCleanup(config);
      expect(JSON.parse(readLog()).lines[0][1]).toBe('quoted *** and ***');
      expect(done()).toBe(1);
      expect(kept()).toEqual([]);
    });

    it('masks an organization database that could not be opened, on a later start', async () => {
      const other = new Database(':memory:');
      other.exec(`CREATE TABLE messages (content TEXT);
        CREATE TABLE finalize_run_steps (exit_code INTEGER, log_storage_kind TEXT,
          log_storage_bucket TEXT, log_storage_region TEXT, log_key TEXT)`);
      other.prepare('INSERT INTO messages VALUES (?)').run(`quoted ${EXPO}`);
      const active = orgDatabases.openOrgDatabases();
      const open = vi.mocked(orgDatabases.openOrgDatabases);
      open.mockReturnValueOnce([...active, { orgId: 'other', handle: null, error: 'locked' }]);
      await runStoredSecretCleanup(config);
      expect(done()).toBe(0);

      const handle = { db: other } as unknown as DbHandle;
      open.mockReturnValueOnce([...active, { orgId: 'other', handle, error: null }]);
      await runStoredSecretCleanup(config);
      expect(other.prepare('SELECT content FROM messages').pluck().get()).toBe('quoted ***');
      expect(done()).toBe(1);
      other.close();
    });

    it('keeps the values when it is interrupted while masking', async () => {
      const db = getDb();
      db.exec(`CREATE TEMP TRIGGER stop_masking BEFORE UPDATE ON messages
                 WHEN OLD.content LIKE '%docker run -d%'
               BEGIN SELECT RAISE(ABORT, 'interrupted'); END`);
      try {
        await runStoredSecretCleanup(config);
      } finally {
        db.exec('DROP TRIGGER stop_masking');
      }
      expect(done()).toBe(0);
      expect(kept()).toHaveLength(2);
      await runStoredSecretCleanup(config);
      clean(JSON.stringify(contents()) + readLog());
      expect(kept()).toEqual([]);
    });
  });

  it('does not touch credentials that are in use', async () => {
    getOrgsDb()
      .prepare(
        `INSERT INTO runner_jobs (id, org_id, project_id, run_id, job_id, matrix_key, image, spec_json, state, enqueued_at, detail)
         VALUES ('q', 'o', 'p', 'r', 'j', '', 'img', ?, 'queued', 1, ?)`,
      )
      .run(JSON.stringify({ env: { GH_TOKEN: GH } }), COMMAND);
    await runStoredSecretCleanup(config);
    const row = getOrgsDb()
      .prepare("SELECT spec_json, detail FROM runner_jobs WHERE id = 'q'")
      .get() as {
      spec_json: string;
      detail: string;
    };
    expect(JSON.parse(row.spec_json).env.GH_TOKEN).toBe(GH);
    clean(row.detail);
  });
});

it('maskStoredCommands leaves JSON valid', () => {
  const text = JSON.stringify([{ a: CUT }, 'x']);
  expect(JSON.parse(maskStoredCommands(text))[1]).toBe('x');
  clean(maskStoredCommands(text));
});

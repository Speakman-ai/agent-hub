/**
 * The test data examples of the bundled `qa-setup` skill. Agents copy them into
 * other projects, so what they promise is checked here: they parse, stop at the
 * first error, run twice, and never start the app on a copy that is not switched
 * off. The SQLite one runs for real. The ones that need a database container run
 * against a `docker` that only records its calls.
 */
import { spawnSync } from 'child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { gzipSync } from 'zlib';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseDevServerConfig } from './dev-server-config.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SKILL = path.join(HERE, 'default-skills', 'qa-setup');
const EXAMPLES = path.join(SKILL, 'references', 'examples');
const files = readdirSync(EXAMPLES).sort();
const scripts = files.filter((f) => f.endsWith('.sh'));
const text = (file: string) => readFileSync(path.join(EXAMPLES, file), 'utf8');
const guide = readFileSync(path.join(SKILL, 'references', 'test-data.md'), 'utf8');

/** A database as production left it, with everything live. */
const LIVE_SQL = `
  CREATE TABLE integrations(id INTEGER PRIMARY KEY, enabled INT, api_key TEXT, access_token TEXT, refresh_token TEXT);
  CREATE TABLE webhooks(id INTEGER PRIMARY KEY, enabled INT, url TEXT);
  CREATE TABLE scheduled_jobs(id INTEGER PRIMARY KEY, enabled INT);
  CREATE TABLE job_queue(id INTEGER PRIMARY KEY, status TEXT);
  CREATE TABLE users(id INTEGER PRIMARY KEY, email TEXT UNIQUE, role TEXT, password TEXT);
  INSERT INTO integrations VALUES (1, 1, 'live-key', 'a', 'r');
  INSERT INTO webhooks VALUES (1, 1, 'https://customer.example/hook');
  INSERT INTO scheduled_jobs VALUES (1, 1);
  INSERT INTO job_queue VALUES (1, 'waiting'), (2, 'done');
  INSERT INTO users VALUES (1, 'customer@example.com', 'user', 'x');`;

const MIGRATE = `
import { DatabaseSync } from 'node:sqlite';
new DatabaseSync('data/app.sqlite').exec(\`
  CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, email TEXT UNIQUE, role TEXT, password TEXT);
  CREATE TABLE IF NOT EXISTS invoices(id INTEGER PRIMARY KEY, number TEXT UNIQUE, ownerId INT, customer TEXT, dueAt TEXT, note TEXT);
  CREATE TABLE IF NOT EXISTS scans(id INTEGER PRIMARY KEY, name TEXT UNIQUE, ownerId INT, runAt TEXT, status TEXT, findings INT);\`);`;

/** The services of the app the seed belongs to. */
const SERVICES = `
import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync('data/app.sqlite');
const by = (table, column) => async (v) => db.prepare(\`SELECT * FROM \${table} WHERE \${column} = ?\`).get(v);
const add = (table) => async (row) => {
  const keys = Object.keys(row);
  const values = Object.values(row).map((v) => (v instanceof Date ? v.toISOString() : v));
  const sql = \`INSERT INTO \${table}(\${keys}) VALUES (\${keys.map(() => '?')})\`;
  return { id: Number(db.prepare(sql).run(...values).lastInsertRowid) };
};
export const users = {
  findByEmail: by('users', 'email'),
  create: add('users'),
  setPassword: async (id, p) => db.prepare('UPDATE users SET password = ? WHERE id = ?').run('hash:' + p, id),
};
export const invoices = {
  findByNumber: by('invoices', 'number'),
  create: add('invoices'),
  update: async (id, { customer, dueAt }) =>
    db.prepare('UPDATE invoices SET customer = ?, dueAt = ? WHERE id = ?').run(customer, dueAt.toISOString(), id),
};
export const scans = {
  findByName: by('scans', 'name'),
  create: (row) => add('scans')({ status: 'waiting', ...row }),
  reschedule: async (id, at) =>
    db.prepare("UPDATE scans SET status = 'waiting', findings = NULL, runAt = ? WHERE id = ?").run(at.toISOString(), id),
  finish: async (id, r) => db.prepare("UPDATE scans SET status = 'finished', findings = ? WHERE id = ?").run(r.findings, id),
};`;

/** Records its arguments, and fails the call named by DOCKER_FAILS. */
const FAKE_DOCKER = `#!/usr/bin/env bash
echo "$*" | tr '\\n' ' ' >> "$CALLS"; echo >> "$CALLS"
case "$*" in *mysql*|*psql*) cat > /dev/null ;; esac
if [ -n "\${DOCKER_FAILS:-}" ]; then case "$*" in *"$DOCKER_FAILS"*) exit 1 ;; esac; fi
exit 0
`;

let dir: string;
const at = (...p: string[]) => path.join(dir, ...p);
function put(file: string, content: string | Buffer): void {
  mkdirSync(path.dirname(at(file)), { recursive: true });
  writeFileSync(at(file), content);
}

function run(script: string, args: string[] = [], env: Record<string, string> = {}) {
  const res = spawnSync('bash', [at('qa', script), ...args], {
    cwd: os.tmpdir(), // The scripts find the project themselves.
    encoding: 'utf8',
    env: {
      PATH: `${at('bin')}:${process.env.PATH}`,
      HOME: dir,
      CALLS: at('calls'),
      ALLOW_TEST_DATA: '1',
      QA_ADMIN_PASSWORD: 'made-up',
      ...env,
    },
  });
  const calls = existsSync(at('calls')) ? readFileSync(at('calls'), 'utf8').trim().split('\n') : [];
  return { status: res.status, output: res.stdout + res.stderr, calls };
}

/** The app's tables, without a connection left open. */
function rows(sql: string): unknown[] {
  const db = new Database(at('data/app.sqlite'), { readonly: true });
  try {
    return db.prepare(sql).all();
  } finally {
    db.close();
  }
}

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'qa-test-data-'));
  mkdirSync(at('qa'));
  for (const file of files) copyFileSync(path.join(EXAMPLES, file), at('qa', file));
  put('bin/docker', FAKE_DOCKER);
  chmodSync(at('bin/docker'), 0o755);
  put(
    'package.json',
    JSON.stringify({
      scripts: { 'db:migrate': 'node migrate.mjs', 'db:seed': 'node qa/seed.mjs' },
    }),
  );
  put('migrate.mjs', MIGRATE);
  put('src/services.mjs', SERVICES);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('every example', () => {
  it.each(scripts)('%s passes a shell check and stops at the first error', (file) => {
    const check = spawnSync('bash', ['-n', path.join(EXAMPLES, file)], { encoding: 'utf8' });
    expect(check.stderr).toBe('');
    expect(check.status).toBe(0);
    expect(text(file)).toMatch(/^#!\/usr\/bin\/env bash\n/);
    expect(text(file)).toMatch(/^set -euo pipefail$/m);
  });

  it.each(scripts)('%s shows a seed command the dev server config accepts', (file) => {
    const seedCommand = /^# +seedCommand +(.+)$/m.exec(text(file))![1]!;
    expect(seedCommand).toContain(`bash qa/${file}`);
    expect(text(file)).toMatch(
      new RegExp(`^# +preview: step +APP_SERVICES=.*bash qa/${file}`, 'm'),
    );
    const parsed = parseDevServerConfig({
      startCommand: 'npm run dev',
      seedCommand,
      portMap: [{ internalPort: 3000, label: 'web', primary: true }],
    });
    expect(parsed).toMatchObject({ ok: true });
  });

  it('is listed in the guide, which names no other', () => {
    const named = [...guide.matchAll(/`([\w-]+\.(?:sh|sql|mjs))`/g)].map(([, f]) => f!);
    expect([...new Set(named)].sort()).toEqual(files);
  });

  it.each(files)('%s holds no credentials', (file) => {
    expect(text(file)).not.toMatch(
      /(password|secret|token|key)\w*["']?\s*[:=]\s*(?!NULL|process\.env)["']?[\w-]{4,}/i,
    );
    expect(text(file)).not.toMatch(/\w+:\/\/[^\s/]+:[^\s/]+@/);
  });

  it('seed.mjs parses', () => {
    expect(spawnSync(process.execPath, ['--check', at('qa/seed.mjs')]).status).toBe(0);
  });
});

it.each(scripts)('%s starts no other service when it runs an app command', (script) => {
  put('tmp/dump', gzipSync('SELECT 1;'));
  // The SQLite script needs a real database, and only this test runs it in a container.
  if (script === 'load-sqlite.sh') {
    const db = new Database(at('tmp/live.sqlite'));
    db.exec(LIVE_SQL);
    db.close();
  }
  const input = script === 'load-sqlite.sh' ? 'tmp/live.sqlite' : 'tmp/dump';
  const { status, output, calls } = run(script, [input], { APP_SERVICES: 'app worker' });
  expect(status, output).toBe(0);
  const runs = calls.filter((call) => call.startsWith('compose run '));
  expect(runs).toHaveLength(2);
  for (const call of runs) expect(call).toContain(' --no-deps ');
});

describe('load-sqlite.sh', () => {
  beforeEach(() => {
    mkdirSync(at('tmp'));
    const db = new Database(at('tmp/qa.sqlite'));
    db.exec(LIVE_SQL);
    db.close();
  });
  const load = (env = {}) => run('load-sqlite.sh', ['tmp/qa.sqlite'], env);

  it('restores, switches off, migrates and seeds, also a second time', () => {
    for (const round of [1, 2]) {
      const res = load();
      expect(res.status, `round ${round}: ${res.output}`).toBe(0);
      expect(res.calls).toEqual([]);
      expect(rows('SELECT * FROM integrations')).toEqual([
        { id: 1, enabled: 0, api_key: null, access_token: null, refresh_token: null },
      ]);
      expect(rows('SELECT enabled, url FROM webhooks')).toEqual([
        { enabled: 0, url: 'http://127.0.0.1:9/switched-off' },
      ]);
      expect(rows('SELECT enabled FROM scheduled_jobs')).toEqual([{ enabled: 0 }]);
      expect(rows('SELECT status FROM job_queue')).toEqual([{ status: 'done' }]);
      expect(rows('SELECT email, password FROM users ORDER BY id')).toEqual([
        { email: 'customer@example.com', password: 'x' },
        { email: 'qa-admin@example.com', password: 'hash:made-up' },
      ]);
      expect(rows('SELECT number FROM invoices ORDER BY id')).toEqual([
        { number: 'QA-OVERDUE' },
        { number: 'QA-OPEN' },
      ]);
      expect(rows('SELECT status, findings FROM scans ORDER BY id')).toEqual([
        { status: 'finished', findings: 3 },
        { status: 'waiting', findings: null },
      ]);
    }
  });

  it('adds nothing twice when only the seed runs again', () => {
    expect(load().status).toBe(0);
    const res = run('seed-only.sh');
    expect(res.status, res.output).toBe(0);
    expect(rows('SELECT count(*) AS n FROM users')).toEqual([{ n: 2 }]);
    expect(rows('SELECT count(*) AS n FROM invoices')).toEqual([{ n: 2 }]);
    expect(rows('SELECT count(*) AS n FROM scans')).toEqual([{ n: 2 }]);
  });

  it('puts dates and states back when the seed runs again later', () => {
    expect(load().status).toBe(0);
    const db = new Database(at('data/app.sqlite'));
    db.exec(`UPDATE invoices SET dueAt = '2020-01-01T00:00:00.000Z';
      UPDATE scans SET runAt = '2020-01-01T00:00:00.000Z', status = 'finished', findings = 9
        WHERE name = 'QA waiting scan';
      UPDATE scans SET status = 'waiting', findings = NULL WHERE name = 'QA finished scan';`);
    db.close();
    const res = run('seed-only.sh');
    expect(res.status, res.output).toBe(0);
    const due = (rows('SELECT dueAt FROM invoices ORDER BY id') as Array<{ dueAt: string }>).map(
      (row) => Math.round((Date.parse(row.dueAt) - Date.now()) / 86_400_000),
    );
    expect(due).toEqual([-45, 14]);
    expect(rows('SELECT name, status, findings FROM scans ORDER BY id')).toEqual([
      { name: 'QA finished scan', status: 'finished', findings: 3 },
      { name: 'QA waiting scan', status: 'waiting', findings: null },
    ]);
    const [scan] = rows("SELECT runAt FROM scans WHERE name = 'QA waiting scan'") as Array<{
      runAt: string;
    }>;
    expect(Date.parse(scan!.runAt)).toBeGreaterThan(Date.now());
  });

  it('stops before the migrations, with nothing half switched off, when that SQL fails', () => {
    writeFileSync(at('qa/switch-off.sql'), `${text('switch-off.sql')}\nUPDATE nope SET a = 1;\n`);
    const res = load({ APP_SERVICES: 'app worker' });
    expect(res.status).not.toBe(0);
    expect(res.output).toContain('no such table: nope');
    expect(rows('SELECT enabled FROM integrations')).toEqual([{ enabled: 1 }]);
    expect(res.calls).toEqual(['compose stop app worker']);
  });

  it('leaves a database alone unless test data is allowed', () => {
    put('data/app.sqlite', 'mine');
    const res = load({ ALLOW_TEST_DATA: '' });
    expect(res.status).toBe(1);
    expect(res.output).toContain('ALLOW_TEST_DATA=1');
    expect(readFileSync(at('data/app.sqlite'), 'utf8')).toBe('mine');
  });

  it('says so when the login has no password', () => {
    const res = load({ QA_ADMIN_PASSWORD: '' });
    expect(res.status).not.toBe(0);
    expect(res.output).toContain('QA_ADMIN_PASSWORD is not set');
  });
});

describe.each([
  ['load-postgres.sh', 'pg_restore', 'ON_ERROR_STOP'],
  ['load-mysql.sh', 'DROP DATABASE', 'mysql -uroot "$MYSQL_DATABASE"'],
])('%s', (script, restore, sql) => {
  beforeEach(() => put('tmp/dump', gzipSync('SELECT 1;')));
  const load = (env = {}) => run(script, ['tmp/dump'], env);

  it('keeps the app stopped until the copy is switched off, migrated and seeded', () => {
    const { status, output, calls } = load({ APP_SERVICES: 'app worker' });
    expect(status, output).toBe(0);
    const order = [
      'compose stop app worker',
      'compose up -d --no-build db',
      restore,
      sql,
      'app npm run db:migrate',
      'app npm run db:seed',
      'compose start app worker',
    ].map((part) => calls.map((call) => call.includes(part)).lastIndexOf(true));
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(calls.at(-1)).toBe('compose start app worker');
  });

  it('starts nothing when a step fails', () => {
    for (const failing of [restore, 'db:migrate', 'db:seed']) {
      rmSync(at('calls'), { force: true });
      const { status, calls } = load({ APP_SERVICES: 'app', DOCKER_FAILS: failing });
      expect(status).not.toBe(0);
      expect(calls.at(-1)).toContain(failing);
    }
  });

  it('touches nothing without a dump, or unless test data is allowed', () => {
    expect(run(script, ['tmp/none'])).toMatchObject({ status: 1, calls: [] });
    expect(load({ ALLOW_TEST_DATA: '' })).toMatchObject({ status: 1, calls: [] });
  });
});

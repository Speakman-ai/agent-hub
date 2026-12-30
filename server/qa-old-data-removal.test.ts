/** Removing what QA against deployed servers left, from real upgrades of a released database. */
import './test/setup.js';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import fc from 'fast-check';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb, initDb } from './db.js';
import { normalizeKanbanTitle } from './kanban-title.js';
import {
  isOldQaPlan,
  removeOldQaData,
  wordMask,
  type QaOldDataStep,
} from './qa-old-data-removal.js';
import { __setSecretCryptoKeyFilePathForTests, encryptSecret } from './secret-crypto.js';
import {
  insertOldQaData,
  OLD_QA_NOTE_PASSWORD,
  OLD_QA_TABLES,
  oldQaColumns,
} from './test/old-qa-data.js';
import { createReleasedDatabase } from './test/released-database.js';

const orgRoot = vi.hoisted(() => ({ dir: '' }));
vi.mock('./orgs.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./orgs.js')>()),
  orgDataDir: (id: string) => path.join(orgRoot.dir, id),
}));

import { openOrgDatabases } from './org-databases.js';
import { getOrgsDb, initOrgsDb, setActiveOrgId, setOrgsDbPathForTests } from './orgs.js';

const DEPLOYED = 'p"w /dé1';
const FINALIZE = 'seed-pw-2';
const STEPS: QaOldDataStep[] = [
  'exported',
  'rows-deleted',
  'tables-dropped',
  'columns-dropped',
  'marked',
];

const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
const tempDir = () => mkdtempSync(path.join(tmpdir(), 'ah-old-qa-'));

beforeEach(() => {
  errors.mockClear();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  __setSecretCryptoKeyFilePathForTests(path.join(tempDir(), 'key'));
});

/** A database of the newest release with old and new QA data in it. */
function oldDatabase(dir = tempDir(), change?: (db: Database.Database) => void): string {
  createReleasedDatabase(dir, (db) => {
    insertOldQaData(db, {
      deployedPasswordEnc: encryptSecret(DEPLOYED),
      finalizePasswordEnc: encryptSecret(FINALIZE),
      textWithPasswords: `Sign in with ${DEPLOYED}, ${FINALIZE} or ${OLD_QA_NOTE_PASSWORD}.`,
      evidence: { url: `https://x.example/?p=${encodeURIComponent(DEPLOYED)}`, typed: [DEPLOYED] },
    });
    change?.(db);
  });
  return dir;
}

const exportsIn = (dir: string) => readdirSync(dir).filter((f) => f.startsWith('old-qa-data'));
const readExport = (dir: string) =>
  JSON.parse(readFileSync(path.join(dir, exportsIn(dir)[0]!), 'utf8')) as Record<
    'plans' | 'cases' | 'runs' | 'results',
    Array<Record<string, unknown>>
  >;

const KEPT_TABLES = [
  ...['qa_plans', 'qa_cases', 'qa_runs', 'qa_results', 'qa_environments', 'finalize_qa_plans'],
  ...['finalize_qa_rounds', 'qa_readiness_checks', 'qa_run_videos', 'qa_run_video_parts'],
  ...['qa_sign_ins', 'kanban_cards'],
];

/** Every row that is not of the old module, without the columns that are dropped. */
function keptRows(db: Database.Database) {
  const dropped = new Set(oldQaColumns(db));
  return Object.fromEntries(
    KEPT_TABLES.map((table) => [
      table,
      (db.prepare(`SELECT * FROM ${table}`).all() as Array<Record<string, unknown>>)
        .map((row) =>
          Object.fromEntries(Object.entries(row).filter(([c]) => !dropped.has(`${table}.${c}`))),
        )
        .filter(
          (row) =>
            ![row.id, row.plan_id].some((v) => /^(old|sweep)-/.test(String(v))) &&
            row.purpose !== 'deployed' &&
            !/^(old|sweep)-/.test(String(row.run_id)),
        ),
    ]),
  );
}

/** A connection of its own, so the file is read as the next start finds it. */
function inspect<T>(dir: string, read: (db: Database.Database) => T): T {
  const db = new Database(path.join(dir, 'agent-hub.db'), { readonly: true });
  try {
    return read(db);
  } finally {
    db.close();
  }
}

const tableNames = (db: Database.Database) =>
  db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).pluck().all() as string[];

function expectRemoved(dir: string, before: ReturnType<typeof keptRows>) {
  inspect(dir, (db) => {
    // Not toEqual: opening it also added the columns newer than that release.
    expect(keptRows(db)).toMatchObject(before);
    expect(db.prepare('SELECT id FROM qa_plans ORDER BY id').pluck().all()).toEqual([
      'finalize-plan',
      'readiness-plan',
    ]);
    for (const table of ['qa_cases', 'qa_runs', 'qa_results']) {
      expect(db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get()).toBe(2);
    }
    expect(db.prepare('SELECT name FROM qa_environments').pluck().all()).toEqual(['Finalize']);
    expect(oldQaColumns(db)).toEqual([]);
    expect(tableNames(db).filter((t) => OLD_QA_TABLES.includes(t))).toEqual([]);
    expect(db.pragma('foreign_key_check')).toEqual([]);
    expect(db.prepare('SELECT COUNT(*) FROM qa_old_data_removal').pluck().get()).toBe(1);
  });
  expect(exportsIn(dir)).toEqual([expect.stringMatching(/^old-qa-data-\d{4}-\d\d-\d\d\.json$/)]);
  const { plans, cases, runs, results } = readExport(dir);
  expect([plans, cases, runs, results].map((rows) => rows.length)).toEqual([2, 3, 4, 4]);
}

function expectUntouched(dir: string, before: ReturnType<typeof keptRows>) {
  inspect(dir, (db) => {
    expect(keptRows(db)).toMatchObject(before);
    expect(db.prepare('SELECT COUNT(*) FROM qa_plans').pluck().get()).toBe(4);
    expect(db.prepare('SELECT COUNT(*) FROM qa_results').pluck().get()).toBe(6);
    expect(db.prepare('SELECT COUNT(*) FROM qa_environments').pluck().get()).toBe(2);
    expect(db.prepare('SELECT COUNT(*) FROM qa_project_settings').pluck().get()).toBe(1);
    expect(oldQaColumns(db)).toContain('qa_plans.approved_by');
    expect(db.prepare('SELECT COUNT(*) FROM qa_old_data_removal').pluck().get()).toBe(0);
  });
}

describe('opening a database of the newest release', () => {
  it('exports and removes the old data, and leaves Finalize QA and readiness as they were', () => {
    const dir = oldDatabase();
    const before = inspect(dir, keptRows);
    expect(before.qa_results).toHaveLength(2);
    initDb(dir);
    expectRemoved(dir, before);
    expect(errors).not.toHaveBeenCalled();
  });

  it('writes the export without passwords or notes, for the owner of the process only', () => {
    const dir = oldDatabase();
    initDb(dir);
    const file = path.join(dir, exportsIn(dir)[0]!);
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
    const text = readFileSync(file, 'utf8');
    for (const secret of [
      ...[DEPLOYED, JSON.stringify(DEPLOYED).slice(1, -1), encodeURIComponent(DEPLOYED)],
      ...[FINALIZE, OLD_QA_NOTE_PASSWORD, 'Ask Ann first', 'Sees all shops', 'password_enc'],
    ]) {
      expect(text).not.toContain(secret);
    }
    const { plans, cases, results } = readExport(dir);
    expect(plans[0]).toMatchObject({ id: 'old-plan', signed_off_by: 'ann', kind: 'manual' });
    expect(cases[0]!.steps).toBe('Sign in with ***, *** or ***');
    expect(results[0]).toMatchObject({
      ...{ finding_card_id: 'finding', original_verdict: 'pass' },
      evidence: { url: '***', typed: ['***'] },
    });
  });

  it.each([
    ['short', 'password: abc', 'abc'],
    ['numeric', 'Every account uses 123456.', '123456'],
    ['an ordinary word', 'Every account uses sunflower.', 'sunflower'],
    ['a function word', 'Every account uses other.', 'other'],
    ['a short function word', 'Everyone types it', 'it'],
    ['with symbols', 'Use p@s/s! everywhere', 'p@s/s!'],
    ['with other letters', 'Use dé1é everywhere', 'dé1é'],
    ['only symbols', 'Use !?!? everywhere', '!?!?'],
    ['a single sign', 'Use ! everywhere', '!'],
    ['only full stops', 'Every account uses ........', '........'],
    ['only symbols, after a colon', 'password:$#$#.', '$#$#'],
  ])('hides a password only a note has, however it is written: %s', (_what, note, password) => {
    const encoded = encodeURIComponent(password);
    const forms = [
      ...[password, `"${password}"`, `(${password}),`, password.toUpperCase(), `x:${password}`],
      ...[`user1${password}`, `${password}2`, `p=${password}&x=1`, `a_${password}_b`],
      ...[`https://x.example/?p=${encoded}`, `https://x.example/?p=%22${encoded}%22`],
      ...[`?p=%2522${encodeURIComponent(encoded)}%2522`, `?p=%27${encoded.toLowerCase()}%27`],
      ...[`{\\"p\\":\\"${password}\\"}`, `\\u0022${password}\\u0022`, `\\n${password}`],
      ...[`&quot;${password}&quot;`, `&#34;${password}&#34;`],
    ];
    for (const where of ['environment', 'account']) {
      const dir = oldDatabase(undefined, (db) => {
        const accounts = JSON.stringify([
          { id: 'a', label: 'A', username: 'a', password_enc: '', notes: note },
        ]);
        db.prepare(`UPDATE qa_environments SET notes = ?, accounts = ? WHERE id = 'Dev'`).run(
          ...(where === 'account' ? ['', accounts] : [note, '[]']),
        );
        const text = forms.join(' then ');
        db.prepare(`UPDATE qa_plans SET title = @t, goal = @t, target_url = @t`).run({ t: text });
        db.prepare(`UPDATE qa_cases SET title = @t, steps = @t, expected = @t`).run({ t: text });
        db.prepare(`UPDATE qa_results SET actual = @t, notes = @t, evidence = @e`).run({
          t: text,
          e: JSON.stringify({ requests: forms.map((url) => ({ url })) }),
        });
      });
      initDb(dir);
      const { plans, cases, results } = readExport(dir);
      const texts = [
        ...plans.flatMap((p) => [p.title, p.goal, p.target_url]),
        ...cases.flatMap((c) => [c.title, c.steps, c.expected]),
        ...results.flatMap((r) => [r.actual, r.notes]),
      ].map((t) => String(t).split(' then '));
      const recorded = results.map((r) =>
        (r.evidence as { requests: Array<{ url: string }> }).requests.map((q) => q.url),
      );
      for (const written of [...texts, ...recorded]) {
        expect(written).toHaveLength(forms.length);
        for (const form of written) expect(form).toMatch(/^["(]?(x:)?\*\*\*["),]*$/);
      }
      expect(plans[0]).toMatchObject({ id: 'old-plan', kind: 'manual' });
    }
  });

  it('never leaves a password of three characters or more, whatever it is and wherever it stands', () => {
    const character = fc.oneof(
      fc.constantFrom(...'abcEtho019.,;:!?-_\'"`()[]{}<>/\\|@#$%^&*+=~'),
      fc.string({ unit: 'grapheme', minLength: 1, maxLength: 1 }),
    );
    const password = fc
      .array(character, { minLength: 3, maxLength: 12 })
      .map((c) => c.join(''))
      .filter((p) => !/\s/.test(p.normalize('NFKC')) && p.normalize('NFKC').length >= 3)
      // The mark itself is made of these.
      .filter((p) => !/^\*+$/.test(p));
    const around = fc.constantFrom('', ' ', 'Type', 'other', '"', '(', '.', ', ', '7', '?p=', '/');
    const note = fc.constantFrom(
      (p: string) => p,
      (p: string) => `Every account uses ${p}.`,
      (p: string) => `password:${p}, for all`,
      (p: string) => `("${p}")`,
    );
    fc.assert(
      fc.property(password, note, around, around, (p, write, before, after) => {
        const mask = wordMask([write(p)]);
        const plain = (t: string) => t.normalize('NFKC').toLowerCase();
        for (const text of [p, p.toUpperCase(), encodeURIComponent(p)]) {
          const written = mask(`Sign in with ${before}${text}${after} and go`);
          for (const left of written.split('***')) expect(plain(left)).not.toContain(plain(p));
        }
      }),
      { numRuns: 5000 },
    );
  });

  it('keeps the text that no note or password shares', () => {
    const dir = oldDatabase(undefined, (db) =>
      db.exec(`UPDATE qa_cases SET steps = 'Open /cart?id=7, then press "Pay now" 3 times.'`),
    );
    initDb(dir);
    expect(readExport(dir).cases[0]!.steps).toBe('Open /cart?id=7, then press "Pay now" 3 times.');
  });

  it('keeps finding cards and their screenshots, and leaves the other hidden sessions to the purge', () => {
    initDb(oldDatabase());
    const db = getDb();
    expect(db.prepare('SELECT id, labels FROM kanban_cards').all()).toEqual([
      { id: 'finding', labels: 'qa-finding' },
    ]);
    const archived = db
      .prepare('SELECT id FROM sessions WHERE deleted_at IS NOT NULL ORDER BY id')
      .pluck()
      .all();
    expect(archived).toEqual(['finalize-session', 'old-archived', 'old-authoring', 'old-open']);
    expect(db.prepare('SELECT COUNT(*) FROM sessions').pluck().get()).toBe(7);
  });

  it('still knows the plans it removed', () => {
    initDb(oldDatabase());
    expect(isOldQaPlan(getDb(), 'shop', 'old-plan')).toBe(true);
    expect(isOldQaPlan(getDb(), 'other', 'old-plan')).toBe(false);
    expect(isOldQaPlan(getDb(), 'shop', 'finalize-plan')).toBe(false);
  });

  it('writes no file when there are no old plans, and drops the deployed servers anyway', () => {
    const dir = oldDatabase(undefined, (db) =>
      db.exec(`DELETE FROM qa_plans WHERE kind IN ('manual', 'release_sweep')`),
    );
    initDb(dir);
    expect(exportsIn(dir)).toEqual([]);
    expect(getDb().prepare('SELECT name FROM qa_environments').pluck().all()).toEqual(['Finalize']);
    expect(oldQaColumns(getDb())).toEqual([]);
  });

  it('leaves a plan that Finalize or a readiness check recorded, whatever its kind', () => {
    const dir = oldDatabase(undefined, (db) =>
      db.exec(
        `UPDATE qa_plans SET kind = 'manual' WHERE id IN ('finalize-plan', 'readiness-plan')`,
      ),
    );
    const before = inspect(dir, keptRows);
    initDb(dir);
    expectRemoved(dir, before);
  });
});

it('keeps acceptance cases, which people also write', () => {
  const dir = tempDir();
  initDb(dir);
  const db = getDb();
  db.exec(`
    DELETE FROM qa_old_data_removal;
    INSERT INTO qa_plans (id, project_id, title, target_url, kind, case_state, created_by)
      VALUES ('cases', 'shop', 'T', '', 'card', 'approved', 'person'),
             ('hand-written', 'shop', 'T', '', 'manual', NULL, 'person');
    INSERT INTO qa_cases (id, plan_id, title) VALUES ('c1', 'cases', 'Pay'), ('c2', 'hand-written', 'Old');
  `);
  expect(removeOldQaData(db, dir)).toBe(true);
  expect(db.prepare('SELECT id, case_state FROM qa_plans').all()).toEqual([
    { id: 'cases', case_state: 'approved' },
  ]);
  expect(db.prepare('SELECT id FROM qa_cases').pluck().all()).toEqual(['c1']);
});

describe('a second time', () => {
  it('does nothing', () => {
    const dir = oldDatabase();
    initDb(dir);
    const file = path.join(dir, exportsIn(dir)[0]!);
    const written = readFileSync(file, 'utf8');
    getDb().exec(`INSERT INTO qa_plans (id, project_id, title, target_url, kind)
                  VALUES ('later', 'shop', 'T', '', 'manual')`);
    expect(removeOldQaData(getDb(), dir)).toBe(true);
    const next = tempDir();
    cpSync(dir, next, { recursive: true });
    initDb(next);
    expect(getDb().prepare(`SELECT 1 FROM qa_plans WHERE id = 'later'`).get()).toBeDefined();
    expect(readFileSync(file, 'utf8')).toBe(written);
  });
});

describe('a failure', () => {
  const today = () => `old-qa-data-${new Date().toISOString().slice(0, 10)}.json`;

  it('to write the export deletes nothing, and the next start does it', () => {
    const dir = oldDatabase();
    const before = inspect(dir, keptRows);
    mkdirSync(path.join(dir, today()));
    initDb(dir);
    expect(getDb().prepare('SELECT 1 AS one').get()).toEqual({ one: 1 });
    expect(errors.mock.calls.map(([l]) => String(l))).toEqual([
      expect.stringContaining('could not be removed. Nothing was deleted'),
    ]);
    expectUntouched(dir, before);
    // New plans and links work meanwhile.
    expect(isOldQaPlan(getDb(), 'shop', 'old-plan')).toBe(true);

    rmSync(path.join(dir, today()), { recursive: true });
    const next = tempDir();
    cpSync(dir, next, { recursive: true });
    initDb(next);
    expectRemoved(next, before);
  });

  it('to read a password deletes nothing and writes nothing', () => {
    const dir = oldDatabase();
    const before = inspect(dir, keptRows);
    __setSecretCryptoKeyFilePathForTests(path.join(tempDir(), 'another-key'));
    initDb(dir);
    expectUntouched(dir, before);
    expect(exportsIn(dir)).toEqual([]);
    expect(errors).toHaveBeenCalledTimes(1);
  });

  /** Opened while the export could not be written, so nothing is removed yet. */
  function waiting() {
    const dir = oldDatabase();
    mkdirSync(path.join(dir, today()));
    initDb(dir);
    rmSync(path.join(dir, today()), { recursive: true });
    return { dir, before: inspect(dir, keptRows) };
  }

  it('after any step leaves the data, and the next attempt ends the same', () => {
    const { dir, before } = waiting();
    for (const at of STEPS) {
      const afterStep = (step: QaOldDataStep) => {
        if (step === at) throw new Error('stop');
      };
      expect(removeOldQaData(getDb(), dir, { afterStep })).toBe(false);
      expectUntouched(dir, before);
    }
    expect(removeOldQaData(getDb(), dir)).toBe(true);
    expectRemoved(dir, before);
  });

  it('of the machine after any step loses nothing', () => {
    const { dir, before } = waiting();
    // What is on disk at that moment is what the next start finds.
    const crashed: string[] = [];
    removeOldQaData(getDb(), dir, {
      afterStep: () => {
        const copy = tempDir();
        cpSync(dir, copy, { recursive: true });
        rmSync(path.join(copy, 'agent-hub.db-shm'), { force: true });
        crashed.push(copy);
      },
    });
    expect(crashed).toHaveLength(STEPS.length);
    for (const copy of crashed) {
      // From an attempt on an earlier day.
      writeFileSync(path.join(copy, 'old-qa-data-2026-01-01.json'), '{}');
      writeFileSync(path.join(copy, 'old-qa-data-2026-01-01.json.tmp'), '{');
      const db = new Database(path.join(copy, 'agent-hub.db'));
      db.function('kanban_title_norm', { deterministic: true }, (v: unknown) =>
        normalizeKanbanTitle(v),
      );
      db.pragma('foreign_keys = ON');
      expect(db.prepare('SELECT COUNT(*) FROM qa_plans').pluck().get()).toBe(4);
      expect(removeOldQaData(db, copy)).toBe(true);
      db.close();
      expectRemoved(copy, before);
    }
  });
});

it('covers every organization, also when one of them cannot be read', () => {
  orgRoot.dir = tempDir();
  setOrgsDbPathForTests(path.join(orgRoot.dir, 'orgs.db'));
  initOrgsDb();
  for (const id of ['broken', 'second']) {
    getOrgsDb()
      .prepare(`INSERT INTO orgs (id, name, mode, position) VALUES (?, ?, 'local', 1)`)
      .run(id, id);
  }
  const dir = (id: string) => path.join(orgRoot.dir, id);
  oldDatabase(dir('default'));
  oldDatabase(dir('second'));
  mkdirSync(dir('broken'));
  writeFileSync(path.join(dir('broken'), 'agent-hub.db'), 'not a database'.repeat(100));
  const before = ['default', 'second'].map((id) => [id, inspect(dir(id), keptRows)] as const);

  initDb(dir('default'));
  setActiveOrgId('default');
  const orgs = openOrgDatabases();
  expect(orgs.find((o) => o.orgId === 'broken')).toMatchObject({ handle: null });
  for (const [id, rows] of before) expectRemoved(dir(id), rows);
  expect(existsSync(path.join(dir('broken'), 'agent-hub.db'))).toBe(true);
  expect(exportsIn(dir('broken'))).toEqual([]);
});

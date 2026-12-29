import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { getDb, initDb } from './db.js';
import {
  buildQaEnvironmentsBlock,
  createQaEnvironment,
  deleteQaEnvironment,
  listQaEnvironments,
  loadQaProjectPasswords,
  QaEnvironmentError,
  qaPasswordPlaceholder,
  qaStepGuard,
  resolveQaPasswordPlaceholders,
  substituteQaTypeText,
  updateQaEnvironment,
} from './qa-environments.js';
import { redactQaSecrets } from './qa-secret-redaction.js';
import { buildQaRunSeed } from './qa-run-kickoff.js';
import { __setSecretCryptoKeyFilePathForTests, MASK } from './secret-crypto.js';

beforeAll(() => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ah-qa-env-'));
  __setSecretCryptoKeyFilePathForTests(path.join(dir, 'key'));
  initDb(dir);
});

beforeEach(() => {
  getDb().exec('DELETE FROM qa_environments');
});

function shop() {
  return createQaEnvironment('proj', {
    name: 'Shop',
    notes: 'Seeded nightly. Feature flag beta_checkout is on.',
    accounts: [
      { label: 'Admin', username: 'admin@example.com', password: 'hunter2-admin' },
      { label: 'Viewer', username: 'viewer@example.com' },
    ],
  });
}

describe('QA environment store', () => {
  it('encrypts passwords and only ever returns the mask', () => {
    const env = shop();
    expect(env.accounts[0]).toMatchObject({ password: MASK, hasPassword: true });
    expect(env.accounts[1]).toMatchObject({ password: '', hasPassword: false });
    const raw = getDb().prepare('SELECT accounts FROM qa_environments').get() as {
      accounts: string;
    };
    expect(raw.accounts).not.toContain('hunter2-admin');
    expect(JSON.stringify(listQaEnvironments('proj'))).not.toContain('hunter2-admin');
  });

  it('keeps a password sent back as the mask, replaces or clears it otherwise', () => {
    const env = shop();
    const [admin, viewer] = env.accounts;
    updateQaEnvironment('proj', env.id, {
      accounts: [
        { id: admin.id, label: 'Admin', username: 'admin@example.com', password: MASK },
        { id: viewer.id, label: 'Viewer', password: 'viewer-pw' },
      ],
    });
    let r = resolveQaPasswordPlaceholders('proj', qaPasswordPlaceholder(admin.id));
    expect(r).toMatchObject({
      ok: true,
      text: 'hunter2-admin',
      secrets: ['hunter2-admin'],
      typed: [{ accountId: admin.id }],
    });
    r = resolveQaPasswordPlaceholders('proj', qaPasswordPlaceholder(viewer.id));
    expect(r.ok && r.text).toBe('viewer-pw');

    updateQaEnvironment('proj', env.id, {
      accounts: [{ id: admin.id, label: 'Admin', password: '' }],
    });
    expect(resolveQaPasswordPlaceholders('proj', qaPasswordPlaceholder(admin.id)).ok).toBe(false);
  });

  it('does not let another project adopt an account id', () => {
    const env = shop();
    const other = createQaEnvironment('proj2', {
      name: 'Shop',
      accounts: [{ id: env.accounts[0].id, label: 'Stolen' }],
    });
    expect(other.accounts[0].id).not.toBe(env.accounts[0].id);
    expect(other.accounts[0].hasPassword).toBe(false);
  });

  it('scopes placeholders to the project', () => {
    const env = shop();
    expect(
      resolveQaPasswordPlaceholders('other', qaPasswordPlaceholder(env.accounts[0].id)),
    ).toEqual(expect.objectContaining({ ok: false }));
  });
});

describe('substituteQaTypeText', () => {
  it('substitutes only in runs that test an environment, on type actions', () => {
    const env = shop();
    const text = qaPasswordPlaceholder(env.accounts[0].id);
    const run = { sessionMode: 'qa', projectId: 'proj', environmentRun: true };
    expect(substituteQaTypeText({ ...run, op: 'type', text })).toMatchObject({
      ok: true,
      text: 'hunter2-admin',
    });
    // Another session, and a QA session that tests no environment.
    for (const other of [{ sessionMode: null }, { environmentRun: false }]) {
      expect(substituteQaTypeText({ ...run, ...other, op: 'type', text }).ok).toBe(false);
    }
    expect(substituteQaTypeText({ ...run, op: 'navigate', text })).toEqual({
      ok: true,
      text,
      secrets: [],
      typed: [],
    });
    expect(substituteQaTypeText({ ...run, sessionMode: null, op: 'type', text: 'plain' })).toEqual({
      ok: true,
      text: 'plain',
      secrets: [],
      typed: [],
    });
  });

  it('redacts substituted secrets from observations', () => {
    expect(redactQaSecrets('typed hunter2-admin ok', ['hunter2-admin'])).toBe('typed *** ok');
    expect(redactQaSecrets('pin is 7a9 here', ['7a9'])).toBe('pin is *** here');
    expect(redactQaSecrets('x', ['x'])).toBe('***');
    expect(redactQaSecrets('unchanged', [''])).toBe('unchanged');
  });
});

describe('seed blocks', () => {
  it('lists the accounts with placeholders, never plaintext', () => {
    const env = shop();
    const block = buildQaEnvironmentsBlock(listQaEnvironments('proj'));
    expect(block).toContain('#### Shop');
    expect(block).toContain('Seeded nightly');
    expect(block).toContain('`admin@example.com`');
    expect(block).toContain(qaPasswordPlaceholder(env.accounts[0].id));
    expect(block).toMatch(
      /\*\*Viewer\*\*, id `acc_\w+`, username `viewer@example.com`, no password/,
    );
    expect(block).not.toContain('hunter2-admin');
    expect(buildQaEnvironmentsBlock([])).toBe('');
  });

  it('the seed of a run carries them', () => {
    shop();
    const run = buildQaRunSeed({
      project: { id: 'proj', name: 'Proj' },
      plan: { id: 'p1', title: 'Checkout', goal: '' },
      run: { id: 'r1', iteration: 1 },
      cases: [{ id: 'c1', title: 'Log in', steps: '1. Log in as Admin', expected: 'Dashboard' }],
      headSha: 'c'.repeat(40),
      environments: listQaEnvironments('proj'),
    });
    expect(run).toContain('### Environments');
    expect(run).toContain('admin@example.com');
    expect(run).not.toContain('hunter2-admin');
  });
});

describe('qaStepGuard across steps', () => {
  /** A fake browser host that remembers what was typed and echoes it later. */
  function fakeHost() {
    let field = '';
    return async (op: string, text: string | undefined) => {
      if (op === 'type') {
        field = text ?? '';
        return { markdown: 'Browser: type ok', hostDetail: 'locator', ui: { summary: 'Typed' } };
      }
      return {
        markdown: `Page text: Password ${field} (shown)`,
        hostDetail: 'read_page',
        ui: { summary: 'Read page', extractPreview: [`value=${field}`] },
      };
    };
  }

  async function step(
    host: ReturnType<typeof fakeHost>,
    sessionMode: string | null,
    op: string,
    text?: string,
  ) {
    const guard = qaStepGuard({ sessionMode, projectId: 'proj', op, text, environmentRun: true });
    if (!guard.ok) throw new Error(guard.error);
    return guard.redact(await host(op, guard.text));
  }

  it('types the real password and redacts it from a later, separate observation', async () => {
    const env = shop();
    const host = fakeHost();
    const typed = await step(host, 'qa', 'type', qaPasswordPlaceholder(env.accounts[0].id));
    expect(JSON.stringify(typed)).not.toContain('hunter2-admin');
    // The page now shows the password; a read_page step that typed nothing
    // must still come back scrubbed.
    const read = await step(host, 'qa', 'read_page');
    expect(read.markdown).toBe('Page text: Password *** (shown)');
    expect(read.ui).toEqual({ summary: 'Read page', extractPreview: ['value=***'] });
  });

  it('also redacts a short password echoed later', async () => {
    const env = createQaEnvironment('proj', {
      name: 'Dev',
      accounts: [{ label: 'Pin', username: 'u', password: '42' }],
    });
    const host = fakeHost();
    await step(host, 'qa', 'type', qaPasswordPlaceholder(env.accounts[0].id));
    expect((await step(host, 'qa', 'read_page')).markdown).not.toContain('42');
  });

  it('leaves results of non-QA sessions untouched', async () => {
    shop();
    const guard = qaStepGuard({
      sessionMode: null,
      projectId: 'proj',
      op: 'read_page',
      text: undefined,
      environmentRun: false,
    });
    expect(guard.ok).toBe(true);
    const r = { markdown: 'hunter2-admin' };
    expect(guard.ok && guard.redact(r)).toBe(r);
  });
});

describe('Finalize QA accounts', () => {
  const finalizeEnv = () =>
    createQaEnvironment('proj', {
      name: 'Finalize',
      purpose: 'finalize',
      accounts: [{ label: 'Admin', username: 'seed', password: 'seed-pw-123' }],
    });

  it('of a stored deployed server are left alone, not used, and still kept out of text', () => {
    // As the removed QA settings stored them.
    const { id } = finalizeEnv();
    getDb().prepare(`UPDATE qa_environments SET purpose = 'deployed' WHERE id = ?`).run(id);
    const deployed = () => getDb().prepare('SELECT * FROM qa_environments WHERE id = ?').get(id);
    const before = deployed();
    const text = qaPasswordPlaceholder(
      (JSON.parse((before as { accounts: string }).accounts) as [{ id: string }])[0].id,
    );
    expect(listQaEnvironments('proj')).toEqual([]);
    expect(resolveQaPasswordPlaceholders('proj', text).ok).toBe(false);
    expect(() => updateQaEnvironment('proj', id, { notes: 'x' })).toThrow(/not found/);
    expect(deleteQaEnvironment('proj', id)).toBe(false);
    // The same name is no conflict.
    expect(finalizeEnv().id).not.toBe(id);
    expect(deployed()).toEqual(before);
    expect(loadQaProjectPasswords('proj')).toEqual(['seed-pw-123', 'seed-pw-123']);
  });

  it('keep at most one main account, and only record a mark', () => {
    const fin = finalizeEnv();
    const stored = () =>
      (getDb().prepare('SELECT accounts FROM qa_environments').get() as { accounts: string })
        .accounts;
    expect(stored()).not.toContain('main');
    const [admin] = fin.accounts;
    const save = (...main: Array<boolean | undefined>) =>
      updateQaEnvironment('proj', fin.id, {
        accounts: [
          { ...admin!, main: main[0] },
          { label: 'Clerk', main: main[1] },
        ],
      }).accounts.map((a) => a.main);
    expect(save(true, undefined)).toEqual([true, false]);
    // A caller that does not know the field keeps the mark; marking another moves it.
    expect(save(undefined, undefined)).toEqual([true, false]);
    expect(save(undefined, true)).toEqual([false, true]);
    expect(() => save(true, true)).toThrow(/Only one account/);
  });

  it('have one entry per project', () => {
    const fin = finalizeEnv();
    expect(finalizeEnv).toThrow(QaEnvironmentError);
    expect(finalizeEnv).toThrow(/already has/);
    // Installed mobile apps read `purpose` and trim `baseUrl`.
    expect(updateQaEnvironment('proj', fin.id, { name: 'Finalize', notes: 'n' })).toMatchObject({
      purpose: 'finalize',
      baseUrl: '',
      notes: 'n',
    });
  });
});

/** Work on self-running projects that waits while another organization becomes active. */
import './setup.js';
import { randomUUID } from 'crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import express from 'express';
import supertest from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hooks = vi.hoisted(() => ({
  root: '',
  duringGit: () => {},
  listedAccounts: () => {},
}));
vi.mock('../orgs.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../orgs.js')>()),
  orgDataDir: (id: string) => `${hooks.root}/${id}`,
}));
vi.mock('../finalize/qa-setup.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../finalize/qa-setup.js')>()),
  defaultBranchCommit: async () => {
    await Promise.resolve();
    hooks.duringGit();
    return { repoPath: hooks.root, branch: 'main', headSha: 'a'.repeat(40) };
  },
}));

vi.mock('../qa-environments.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../qa-environments.js')>();
  const listQaEnvironments: typeof real.listQaEnvironments = (id) => {
    hooks.listedAccounts();
    return real.listQaEnvironments(id);
  };
  return { ...real, listQaEnvironments };
});

import { runApprovalAction } from '../always-ask-agent.js';
import { __resetApprovalWaitersForTests } from '../approval-requests.js';
import { listApprovalRequestsForUser, saveApprovalRule } from '../approvals-store.js';
import { getOrCreateBrowserProfile } from '../browser-profiles-store.js';
import { getDb, getStmts, initDb, openDbHandle, withDbHandle } from '../db.js';
import { maybeRunDeployTriggers } from '../deploy/deploy-trigger-hook.js';
import { parseDeployConfig } from '../deploy/deploy-config.js';
import { createDeployment, listDeployments } from '../deploy/deployment-store.js';
import { listTriggersForProject } from '../deploy/deployment-trigger-store.js';
import { ensureMergeTrigger } from '../deploy/production-merge-trigger.js';
import { upsertServerCiConfig } from '../finalize/ci-config-store.js';
import { markMessageFromPerson } from '../message-person.js';
import { createMembership } from '../memberships-store.js';
import { currentOrg } from '../org-work.js';
import {
  createOrg,
  getActiveOrgId,
  initOrgsDb,
  setActiveOrgId,
  setOrgsDbPathForTests,
} from '../orgs.js';
import { registerAutomaticWorkCheck } from '../project-autonomy.js';
import { findAgent, findProject, reloadProjects, saveProjects } from '../project-model.js';
import { projectSpend } from '../project-spend.js';
import createDeploymentRoutes from '../routes/deployments.js';
import { getSessionOwner } from '../session-ownership.js';
import { activeServerProfileKey } from '../server-profile-scope.js';
import { backfillSpendLedger } from '../spend-ledger.js';
import type { Project } from '../types.js';
import {
  __resetUnattendedSetups,
  endUnattendedSetupTurn,
  startUnattendedSetup,
  sweepUnattendedSetups,
  type UnattendedSetupDeps,
} from '../unattended-setup.js';
import { createUser } from '../users-store.js';
import type { SetupRecordRow } from '../unattended-setup-schema.js';
import { autonomy } from './autonomy.js';

const orgDir = (org: string) => path.join(hooks.root, org);
/** What the switch route does. */
function switchTo(org: string): void {
  initDb(orgDir(org));
  setActiveOrgId(org);
  reloadProjects(orgDir(org));
}
const handleOf = (org: string) => openDbHandle(orgDir(org));
const inOrg = <T>(org: string, fn: () => T): T => withDbHandle(handleOf(org), fn);
const stored = (org: string, id = 'shop'): Project =>
  JSON.parse(readFileSync(path.join(orgDir(org), 'projects.json'), 'utf8')).find(
    (p: Project) => p.id === id,
  );
let ownerUserId: string;
const TRIED = { devServer: { startCommand: 'npm run tried' } };

beforeEach(() => {
  hooks.root = mkdtempSync(path.join(tmpdir(), 'self-running-orgs-'));
  hooks.duringGit = () => {};
  hooks.listedAccounts = () => {};
  setOrgsDbPathForTests(path.join(hooks.root, 'orgs.db'));
  initOrgsDb();
  createOrg({ id: 'b', name: 'B' });
  ownerUserId = createUser({ username: 'o', passwordHash: 'h', createdAt: '2026-01-01' }).id;
  for (const org of ['b', 'default']) createMembership(ownerUserId, org, 'Owner');
  // The same project and agent ids in both, as it can happen.
  for (const org of ['b', 'default']) {
    mkdirSync(orgDir(org), { recursive: true });
    const project = {
      ...{ id: 'shop', name: `Shop of ${org}`, cwd: hooks.root, githubRepo: 'acme/shop' },
      ...{ autonomy: autonomy({ ownerUserId }), prEnv: TRIED },
      agents: [{ id: 'shop-dev', name: 'Dev', engine: 'claude-code', role: 'dev' }],
    };
    writeFileSync(path.join(orgDir(org), 'projects.json'), JSON.stringify([project]));
    initDb(orgDir(org));
  }
  switchTo('default');
});
afterEach(() => {
  __resetUnattendedSetups();
  __resetApprovalWaitersForTests();
  setOrgsDbPathForTests(null);
  rmSync(hooks.root, { recursive: true, force: true });
});

const session = (agentId = 'shop-dev'): string => {
  const id = randomUUID();
  getStmts().createSession.run(id, agentId, 'S', 'claude-code', 'm', 0, 0, 1);
  return id;
};

describe('the merge trigger', () => {
  const triggersIn = (org: string) =>
    inOrg(org, () => listTriggersForProject('shop').map((t) => t.branch_pattern));

  it('is made in the organization of the project', async () => {
    hooks.duringGit = () => switchTo('b');
    await ensureMergeTrigger(findProject('shop')!);
    expect(getActiveOrgId()).toBe('b');
    expect(triggersIn('b')).toEqual([]);
    expect(triggersIn('default')).toEqual(['main']);
  });

  it('deploys there, held by the limits there, at the first merge and at later ones', async () => {
    const project = findProject('shop')!;
    const deployed: string[] = [];
    const asked = new Set<string>();
    const stopAsking = registerAutomaticWorkCheck('test_org', () => {
      asked.add(getActiveOrgId());
      return null;
    });
    const merge = () =>
      maybeRunDeployTriggers(project, 'merge', ['refs/heads/main'], {
        ...{ broadcast: vi.fn(), config: {} as never, findProject, log: () => {} },
        prepareCheckout: async () => {
          switchTo('b');
          return { worktreePath: path.join(hooks.root, 'tree'), resolvedRef: 'a' } as never;
        },
        loadConfig: async () =>
          ({ environments: new Map([['production', { steps: [] }]]) }) as never,
        isEnvironmentDeployable: () => true,
        triggerDeployment: (async (_input: unknown, deps: { findProject: typeof findProject }) => {
          deployed.push(`${getActiveOrgId()}: ${deps.findProject('shop')!.name}`);
          return { id: 'd' };
        }) as never,
      });
    try {
      await merge();
      switchTo('default');
      await merge();
    } finally {
      stopAsking();
    }
    expect(deployed).toEqual(Array(2).fill('default: Shop of default'));
    expect([...asked]).toEqual(['default']);
    expect(triggersIn('b')).toEqual([]);
  });
});

describe('a deploy an agent asks for', () => {
  const post = async (action: '' | '/rollback', autonomyOfA: boolean) => {
    if (!autonomyOfA) delete findProject('shop')!.autonomy;
    const live = createDeployment({
      ...{ projectId: 'shop', environment: 'production', ref: 'v1', trigger: 'manual' },
      status: 'success',
    });
    const config = parseDeployConfig(
      'version: 1\nenvironments:\n  production:\n    runs-on: host\n    steps:\n      - run: ./ship.sh\n',
    );
    const ran = vi.fn(() => {
      throw new Error('not in this test');
    });
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      // An agent's own key: no person sent this.
      Object.assign(req, { authRole: 'Admin', authViaSpawnKey: true, authViaUserApiKey: true });
      next();
    });
    app.use(
      createDeploymentRoutes({ findProject, broadcast: vi.fn(), config: {} } as never, {
        prepareCheckout: async () => {
          switchTo('b');
          // The project with its id there never asks.
          delete findProject('shop')!.autonomy;
          return { worktreePath: path.join(hooks.root, 'tree'), resolvedRef: 'v2' };
        },
        loadConfig: async () => config,
        orchestratorDeps: { hostSpawnStep: ran as never },
      }),
    );
    const at = `/api/projects/shop/deployments${action && `/${live.id}${action}`}`;
    const res = await supertest(app).post(at).send({ environment: 'production', ref: 'v2' });
    return { res, ran };
  };
  const made = (org: string) =>
    inOrg(org, () => listDeployments('shop').filter((d) => d.ref === 'v2'));

  it.each(['', '/rollback'] as const)(
    'waits for a person in its own organization (POST deployments%s)',
    async (action) => {
      const { res, ran } = await post(action, true);
      expect(res.status).toBe(202);
      expect(getActiveOrgId()).toBe('b');
      expect(made('default')).toMatchObject([{ status: 'awaiting_approval' }]);
      expect(made('b')).toEqual([]);
      expect(ran).not.toHaveBeenCalled();
      expect(listApprovalRequestsForUser(ownerUserId, {})).toMatchObject([
        { status: 'pending', orgId: 'default', projectId: 'shop' },
      ]);
    },
  );

  it('asks nobody on a project without the option', async () => {
    const { res } = await post('', false);
    expect(res.status).toBe(202);
    expect(listApprovalRequestsForUser(ownerUserId, {})).toEqual([]);
  });
});

describe('an unattended setup', () => {
  const deps = () =>
    ({
      ...{ findProject, findAgent, saveProjects, broadcast: vi.fn(), handleCancel: vi.fn() },
      config: { dataDir: hooks.root },
      stmts: handleOf('default').stmts,
      handleChat: vi.fn(async () => {}),
    }) as unknown as UnattendedSetupDeps;
  const setupRow = (org: string, sessionId: string) =>
    handleOf(org).db.prepare('SELECT * FROM setup_records WHERE session_id = ?').get(sessionId) as
      | SetupRecordRow
      | undefined;

  /** A run that saved a dev server config to try out. */
  function running(kind = 'dev_server', status = 'running'): string {
    const id = session();
    const undo = { prEnv: { before: null, after: JSON.stringify(TRIED) } };
    getDb()
      .prepare(
        `INSERT INTO setup_records
           (project_id, kind, session_id, agent_id, status, started_at, accepted_at, undo)
         VALUES ('shop', ?, ?, 'shop-dev', ?, ?, ?, ?)`,
      )
      .run(kind, id, status, Date.now(), Date.now() - 120_000, JSON.stringify(undo));
    return id;
  }
  const turn = (sessionId: string, text: string, asked: string[] = []) => ({
    ...{ sessionId, text, asked, willResume: false },
  });

  it('that stops after a switch puts back the settings of its own project only', async () => {
    const id = running();
    const org = handleOf('default');
    switchTo('b');
    await endUnattendedSetupTurn(turn(id, '', ['Which port?']), org, deps());
    expect(setupRow('default', id)).toMatchObject({ status: 'stopped', undo: null });
    expect(stored('default').prEnv).toBeUndefined();
    expect(stored('b').prEnv).toEqual(TRIED);
    expect(findProject('shop')).toMatchObject({ name: 'Shop of b', prEnv: TRIED });
    switchTo('default');
    expect(findProject('shop')!.prEnv).toBeUndefined();
  });

  it('that says it is complete after a switch is not judged by the other project', async () => {
    const id = running();
    const org = handleOf('default');
    const answer = { question: 'Q', decision: 'D', why: 'W', evidence: ['E'], alternative: 'A' };
    const record = {
      ...{ kind: 'dev_server', outcome: 'complete', decisions: [answer] },
      verified: [{ what: 'W', how: 'H', result: 'R' }],
    };
    const text = `<agenthub:setup-record>${JSON.stringify(record)}</agenthub:setup-record>`;
    switchTo('b');
    await endUnattendedSetupTurn(turn(id, text), org, deps());
    // Left for the sweep, which looks at it once its organization is active again.
    expect(setupRow('default', id)).toMatchObject({ status: 'running', reason: null });
  });

  it('is left alone by a sweep during which another organization became active', async () => {
    const [first, second] = [running('finalize', 'finalizing'), running('qa')];
    handleOf('default').stmts.softDeleteSession.run(second);
    const startFinalize = vi.fn(async () => switchTo('b'));
    const seams = { isSessionBusy: () => false, willResume: () => false, startFinalize };
    await sweepUnattendedSetups(seams, deps());
    expect(startFinalize).toHaveBeenCalledWith(first);
    expect(setupRow('default', second)).toMatchObject({ status: 'running' });
    expect(stored('b').prEnv).toEqual(TRIED);
    switchTo('default');
    await sweepUnattendedSetups({ ...seams, startFinalize: async () => {} }, deps());
    expect(setupRow('default', second)).toMatchObject({ status: 'stopped' });
  });

  it('gets its session and owner in the organization it is started in', async () => {
    switchTo('b');
    const project = findProject('shop')!;
    // The Hub was started with the other organization active, whose statements it holds.
    const started = await startUnattendedSetup(deps(), { project, kind: 'finalize' });
    if (!started.ok) throw new Error(started.error);
    expect(getSessionOwner(started.sessionId)).toBe(ownerUserId);
    expect(handleOf('b').stmts.getSession.get(started.sessionId)).toBeTruthy();
    expect(handleOf('default').stmts.getSession.get(started.sessionId)).toBeUndefined();
  });

  it('is not started, and reads nothing of the other organization, after a switch', async () => {
    const project = findProject('shop')!;
    project.browserToolsDefaultEnabled = true;
    upsertServerCiConfig(getStmts(), {
      ...{ projectId: 'shop', yamlText: 'version: 2', updatedBy: null },
    });
    const asked = new Set<string>();
    const stopAsking = registerAutomaticWorkCheck('test_org', () => {
      asked.add(getActiveOrgId());
      return null;
    });
    hooks.duringGit = () => switchTo('b');
    const d = deps();
    const accountsOf: string[] = [];
    hooks.listedAccounts = () => void accountsOf.push(getActiveOrgId());
    const result = await startUnattendedSetup(d, { project, kind: 'qa' });
    stopAsking();
    expect(result).toMatchObject({ ok: false, code: 'organization_changed' });
    expect([...asked]).toEqual(['default']);
    expect(new Set(accountsOf)).toEqual(new Set(['default']));
    expect(d.handleChat).not.toHaveBeenCalled();
    for (const org of ['default', 'b']) {
      expect(handleOf(org).db.prepare('SELECT * FROM sessions').all()).toEqual([]);
    }
  });
});

describe('an approval an agent asks for after a switch', () => {
  const ask = (sessionId: string, action: string, org: ReturnType<typeof currentOrg>) =>
    runApprovalAction(
      { op: 'request', action, target: 'https://mail.example.com' },
      { sessionId, ownerUserId, agentId: 'shop-dev', projectId: 'shop' },
      { org },
      findProject('shop'),
    );

  it('knows that a person is in the chat', async () => {
    const id = session();
    const messageId = randomUUID();
    getStmts().addMessage.run(messageId, id, 'user', 'Go', ...Array(7).fill(null));
    markMessageFromPerson(findProject('shop')!, messageId);
    const org = currentOrg();
    switchTo('b');
    void ask(id, 'purchase', org);
    const [request] = listApprovalRequestsForUser(ownerUserId, { sessionId: id });
    // In the chat: no stored work waits for the answer.
    expect(request).toMatchObject({ orgId: 'default', waiting: null, status: 'pending' });
  });

  it('is answered by the rules of its own organization', async () => {
    const rule = (org: string, effect: 'allow' | 'require') => {
      switchTo(org);
      const profile = getOrCreateBrowserProfile(
        activeServerProfileKey({ userId: ownerUserId, agentId: 'shop-dev', projectId: 'shop' }),
      );
      saveApprovalRule({
        ...{ profileId: profile.id, userId: ownerUserId, domain: 'mail.example.com' },
        ...{ action: 'like', effect },
      } as never);
    };
    rule('b', 'require');
    rule('default', 'allow');
    const id = session();
    const org = currentOrg();
    switchTo('b');
    expect(await ask(id, 'like', org)).toMatchObject({ hostDetail: 'auto_allowed' });
  });
});

it('past spend is recorded for every session, also when another organization becomes active', async () => {
  for (let i = 0; i < 3; i++) {
    const [id, messageId] = [session(), randomUUID()];
    getStmts().addMessage.run(messageId, id, 'assistant', 'Done', ...Array(7).fill(null));
    const result = { type: 'result', text: 'Done', costUsd: 2 };
    getStmts().addSessionEvent.run('message', messageId, 1, 'result', JSON.stringify(result));
  }
  const db = getDb();
  db.prepare('DELETE FROM model_spend_backfill').run();
  const done = backfillSpendLedger(db, (agentId) => findAgent(agentId)?.project.id ?? null);
  writeFileSync(path.join(orgDir('b'), 'projects.json'), '[]');
  switchTo('b');
  await done;
  expect(projectSpend(db, 'shop').totals.priced).toEqual({ turns: 3, usd: 6 });
});

/** Passes of the learning triggers while the organization switches. */
import './setup.js';
import { randomUUID } from 'crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const dirs = vi.hoisted(() => ({ root: '' }));
vi.mock('../orgs.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../orgs.js')>()),
  orgDataDir: (id: string) => `${dirs.root}/${id}`,
}));

import { getDb, getStmts, initDb, openDbHandle, withDbHandle } from '../db.js';
import { CHAT_RULE_RETENTION_MS, sweepChatRules } from '../chat-rules.js';
import { startLearningTriggers, type LearningDeps } from '../learning-triggers.js';
import {
  createOrg,
  getActiveOrgId,
  initOrgsDb,
  setActiveOrgId,
  setOrgsDbPathForTests,
} from '../orgs.js';
import { findProject, getProjects, reloadProjects } from '../project-model.js';
import type { RootCause, RootCauseReflection } from '../reflector.js';
import { insertLink } from '../signals/escaped-defect-store.js';
import { confirmEscapedDefect } from '../signals/escaped-defects.js';

const orgDir = (org: string) => path.join(dirs.root, org);
function switchTo(org: string): void {
  initDb(orgDir(org));
  setActiveOrgId(org);
  reloadProjects(orgDir(org));
}
const inOrg = <T>(org: string, fn: () => T): T => withDbHandle(openDbHandle(orgDir(org)), fn);

const askForRule = (projectId: string, rule: string): void => {
  const sessionId = randomUUID();
  getStmts().createSession.run(sessionId, 'dev', 'S', 'claude-code', 'm', 0, 0, 1);
  getDb()
    .prepare(
      `INSERT INTO chat_rules (message_id, project_id, session_id, sentence, asks_for_rule, created_at)
       VALUES (?, ?, ?, ?, 1, ?)`,
    )
    .run(randomUUID(), projectId, sessionId, rule, Date.now());
};
const proposed = (org: string) =>
  inOrg(org, () =>
    getDb().prepare('SELECT project_id, title FROM correction_checks ORDER BY rowid').raw().all(),
  );

let asked: RootCause[];
let sent: unknown[];
let release: () => void;
let triggers: ReturnType<typeof startLearningTriggers>;

beforeEach(() => {
  dirs.root = mkdtempSync(path.join(tmpdir(), 'learning-orgs-'));
  setOrgsDbPathForTests(path.join(dirs.root, 'orgs.db'));
  initOrgsDb();
  // The same project ids in both, as it can happen.
  for (const org of ['b', 'default']) {
    mkdirSync(orgDir(org), { recursive: true });
    const project = (id: string) => ({
      ...{ id, name: `${id} of ${org}`, cwd: '', agents: [], reflector: { enabled: true } },
    });
    writeFileSync(
      path.join(orgDir(org), 'projects.json'),
      JSON.stringify([project('first'), project('second')]),
    );
    initDb(orgDir(org));
  }
  switchTo('default');
  asked = [];
  sent = [];
  // The first model run waits until it is released.
  const blocked = new Promise<void>((resolve) => (release = resolve));
  const reflect = async (cause: RootCause): Promise<RootCauseReflection> => {
    asked.push(cause);
    if (asked.length === 1) await blocked;
    return {
      outcome: 'proposed',
      draft: { checkKind: 'test', title: cause.label, mistake: 'M', check: 'C' },
    };
  };
  const deps: LearningDeps = {
    ...{ getProjects, reflect, mayRun: () => true },
    broadcast: (event) => void sent.push(event),
  };
  triggers = startLearningTriggers(deps);
});
afterEach(async () => {
  triggers.stop();
  release();
  await triggers.settled();
  rmSync(dirs.root, { recursive: true, force: true });
});

it('finishes a sweep in the organization it began in', async () => {
  askForRule('first', 'Never eat glass');
  askForRule('second', 'Never pet tigers');
  inOrg('b', () => askForRule('second', 'Never juggle knives'));
  const sweep = triggers.sweep();
  await vi.waitFor(() => expect(asked).toHaveLength(1));
  switchTo('b');
  release();
  await sweep;

  expect(asked.map((cause) => cause.project.name)).toEqual([
    'first of default',
    'second of default',
  ]);
  expect(proposed('default')).toEqual([
    ['first', 'a person says: Never eat glass'],
    ['second', 'a person says: Never pet tigers'],
  ]);
  expect(proposed('b')).toEqual([]);
  // Open pages show the other organization.
  expect(getActiveOrgId()).toBe('b');
  expect(sent).toEqual([]);
});

it('proposes for an escaped defect in its organization, also when the switch comes before it is announced', async () => {
  const linkId = randomUUID();
  insertLink(getDb(), {
    ...{ id: linkId, project_id: 'first', defect_kind: 'signal_card', defect_id: 'd' },
    ...{ defect_card_id: null, defect_title: 'Charged twice', defect_seen_at: Date.now() },
    ...{ evidence: '{}', cause_card_id: 'c', cause_pr_url: null, cause_run_id: null },
    ...{ cause_session_id: null, cause_agent_id: null, cause_merged_at: null },
    ...{ cause_files: null, cause_features: '["checkout"]', matched_by: 'path' },
    ...{ confidence: 'medium', state: 'unconfirmed', decided_by_user_id: null, decided_at: null },
    ...{ proposed_case: null, proposed_as: null, created_at: Date.now() },
  });
  getStmts().createKanbanBoard.run('board', 'first', 'Board', 'F');
  getStmts().createKanbanColumn.run('done', 'board', 'Done', 0, null);
  getDb()
    .prepare(
      `INSERT INTO kanban_cards (id, column_id, board_id, title) VALUES ('c', 'done', 'board', 'Pay')`,
    )
    .run();
  const confirmed = confirmEscapedDefect(
    { broadcast: () => {}, findProject },
    { projectId: 'first', cardId: 'c', linkId, userId: null },
  );
  switchTo('b');
  release();
  await confirmed;
  await triggers.settled();
  expect(asked.map((cause) => cause.project.name)).toEqual(['first of default']);
  expect(proposed('default')).toHaveLength(1);
  expect(proposed('b')).toEqual([]);
});

it('deletes old chat sentences in every organization, and those of its projects with the setting off', () => {
  const setOff = (org: string, off: string) => {
    const project = (id: string) => ({
      ...{ id, name: id, cwd: '', agents: [], reflector: { enabled: id !== off } },
    });
    writeFileSync(
      path.join(orgDir(org), 'projects.json'),
      JSON.stringify([project('first'), project('second')]),
    );
  };
  const kept = (org: string) =>
    inOrg(org, () =>
      getDb().prepare('SELECT project_id FROM chat_rules ORDER BY rowid').pluck().all(),
    );
  // The same project id is on in one organization and off in the other.
  createOrg({ id: 'b', name: 'b' });
  setOff('b', 'second');
  for (const org of ['default', 'b']) {
    inOrg(org, () => ['first', 'second'].forEach((id) => askForRule(id, 'Never eat glass')));
  }
  sweepChatRules();
  expect([kept('default'), kept('b')]).toEqual([['first', 'second'], ['first']]);
  sweepChatRules(Date.now() + CHAT_RULE_RETENTION_MS + 1000);
  expect([kept('default'), kept('b')]).toEqual([[], []]);
  expect(getActiveOrgId()).toBe('default');
});

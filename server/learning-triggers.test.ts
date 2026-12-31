/**
 * Proposed checks from the timer's sweep and the escaped defect event to the card,
 * the decision and the counts, on the app's own database. The model is a stub.
 */
import './test/setup.js';
import { randomUUID } from 'crypto';
import type supertest from 'supertest';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cardStartRefusal } from './autonomous.js';
import { FORGOTTEN_QUOTE, noteChatRule, sweepChatRules } from './chat-rules.js';
import { listCorrectionChecks, observeBroadcastForCorrectionChecks } from './correction-checks.js';
import { getDb, getStmts } from './db.js';
import { recordReviewRound } from './finalize/review-history.js';
import { runHubJob } from './hub-jobs.js';
import {
  DISMISSED_QUIET_MS,
  LEARNING_RUNS_PER_DAY,
  LEARNING_WINDOW_MS,
  startLearningTriggers,
  type LearningDeps,
} from './learning-triggers.js';
import { deleteProjectScopedRows } from './project-owner-cascade.js';
import { findProject } from './project-model.js';
import type { RootCause, RootCauseReflection } from './reflector.js';
import { emitEscapedDefect } from './signals/escaped-defect-events.js';
import { getLink, insertLink } from './signals/escaped-defect-store.js';
import { createAgent, createProject, getRequest } from './test/helpers.js';
import type { KanbanCardRow, KanbanEpicRow, Project, RouteDeps, SessionRow } from './types.js';
import type { CheckProposal, CheckProposalStats } from '../shared/utils/checkProposals.js';
import { writeToolError } from './tool-errors.js';
import { signalSettings } from '../shared/utils/signals.js';

const DAY = 24 * 60 * 60 * 1000;
/** Noon, so that a few hours more are the same UTC day. */
const NOW = Date.parse('2026-12-15T12:00:00Z');
const DRAFT = {
  checkKind: 'lint_rule' as const,
  title: 'Forbid the thing',
  mistake: 'The thing is done again and again.',
  check: 'A lint rule that fails when the thing is done.',
};

let request: supertest.Agent;
let deps: RouteDeps;
let now: number;
let triggers: ReturnType<typeof startLearningTriggers>;
const reflect = vi.fn<(cause: RootCause) => Promise<RootCauseReflection>>();
let projects: Project[] = [];

beforeAll(async () => {
  request = await getRequest();
  ({ routeDeps: deps } = await import('./index.js'));
}, 60_000);
beforeEach(() => {
  now = NOW;
  projects = [];
  reflect.mockReset().mockResolvedValue({ outcome: 'proposed', draft: DRAFT });
  triggers = startLearningTriggers({
    ...(deps as LearningDeps),
    ...{ getProjects: () => projects, now: () => now, reflect },
  });
});
afterEach(async () => {
  triggers.stop();
  await triggers.settled();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function setup(reflector: Project['reflector'] = { enabled: true, dailyCap: 50 }) {
  const id = (await createProject()).id as string;
  const agentId = (await createAgent({ projectId: id, role: 'dev' })).id as string;
  const project = findProject(id)!;
  project.reflector = reflector;
  projects.push(project);
  const base = `/api/projects/${id}`;
  const board = async () =>
    (await request.get(`${base}/board`).expect(200)).body as {
      columns: Array<{ id: string; name: string }>;
    };
  const { columns } = await board();
  const column = (name: string) => columns.find((c) => c.name === name)!.id;

  /** A card with its session and a Finalize run. */
  const change = async () => {
    const sessionId = randomUUID();
    getStmts().createSession.run(sessionId, agentId, 'S', 'claude-code', 'm', 0, 0, 1);
    const card = await request
      .post(`${base}/board/cards`)
      .send({ title: `Card ${sessionId}`, columnId: column('Done') })
      .expect(200);
    const cardId = card.body.id as string;
    return { cardId, sessionId, runId: addRun(cardId, sessionId) };
  };
  const addRun = (
    cardId: string,
    sessionId: string | null,
    retryOf: string | null = null,
  ): string => {
    const runId = randomUUID();
    getDb()
      .prepare(
        `INSERT INTO finalize_runs (id, card_id, session_id, project_id, branch, head_sha,
           idempotency_key, status, trigger_source, triggered_by_user_id, author_name, author_email,
           started_at, retry_of_run_id)
         VALUES (?, ?, ?, ?, 'b', 'h', ?, 'pushed', 'user', 'u', 'n', 'e', ?, ?)`,
      )
      .run(runId, cardId, sessionId, id, runId, now, retryOf);
    return runId;
  };
  type Change = Awaited<ReturnType<typeof change>>;
  const qaFail = (
    { runId }: Pick<Change, 'runId'>,
    opts: { title?: string; feature?: string | null; at?: number; verdict?: string } = {},
  ) => {
    const { title = 'Pay', feature = 'checkout', at = now, verdict = 'fail' } = opts;
    const planId = randomUUID();
    const caseId = randomUUID();
    const db = getDb();
    db.prepare(
      `INSERT INTO qa_plans (id, project_id, title, target_url, kind) VALUES (?, ?, 'P', '', 'finalize')`,
    ).run(planId, id);
    db.prepare('INSERT INTO qa_cases (id, plan_id, title, feature_id) VALUES (?, ?, ?, ?)').run(
      ...[caseId, planId, title, feature],
    );
    const attempts = [{ qaRunId: randomUUID(), verdict }];
    db.prepare(
      'INSERT INTO finalize_qa_rounds (run_id, recorded_at, project_id, progress) VALUES (?, ?, ?, ?)',
    ).run(runId, at, id, JSON.stringify({ cases: [{ caseId, title, attempts }] }));
  };
  const review = (
    c: Change,
    category = 'security',
    file = 'src/pay/card.ts',
    body = 'Not escaped.',
  ) =>
    recordReviewRound(getStmts(), {
      ...{ runId: c.runId, projectId: id, cardId: c.cardId, sessionId: c.sessionId },
      ...{ verdict: 'changes_requested', loopRound: 1, now },
      findings: [{ file_path: file, line_start: 1, line_end: 1, body, category }],
    });
  const defect = (
    c: Change,
    opts: { confidence?: 'high' | 'medium'; feature?: string; at?: number } = {},
  ) => {
    const { confidence = 'high', feature = 'checkout', at = now } = opts;
    const linkId = randomUUID();
    insertLink(getDb(), {
      ...{ id: linkId, project_id: id, defect_kind: 'signal_card', defect_id: linkId },
      ...{ defect_card_id: null, defect_title: 'Charged twice', defect_seen_at: at },
      ...{ evidence: '{}', cause_card_id: c.cardId, cause_pr_url: null, cause_run_id: c.runId },
      ...{ cause_session_id: c.sessionId, cause_agent_id: agentId, cause_merged_at: at },
      ...{ cause_files: null, cause_features: JSON.stringify([feature]) },
      ...{ matched_by: 'release_path', confidence, state: 'unconfirmed' },
      ...{ decided_by_user_id: null, decided_at: null, proposed_case: null, proposed_as: null },
      created_at: at,
    });
    return linkId;
  };
  const say = (sessionId: string, content: string, at = now) =>
    noteChatRule(project, { id: randomUUID(), sessionId, content }, at);
  const toolError = (
    sessionId: string | null,
    summary = 'Connection refused by the test database',
    opts: { tool?: string; at?: number; resolution?: string; reportedBy?: 'agent' | 'hub' } = {},
  ) => {
    const { tool = 'Bash', at = now, resolution = 'unresolved', reportedBy = 'agent' } = opts;
    const line = ['TOOL_ERROR', new Date(at).toISOString(), tool, 'npm test', 'exit 1', summary];
    const tail = JSON.stringify({ v: 2, resolution });
    expect(
      writeToolError([...line, tail].join(' | '), { projectId: id, sessionId, reportedBy }),
    ).toBeTruthy();
  };
  const proposals = async (status = 'all') =>
    (await request.get(`${base}/check-proposals?status=${status}`).expect(200)).body
      .proposals as CheckProposal[];
  const decide = (proposalId: string, action: 'approve' | 'dismiss') =>
    request.post(`${base}/check-proposals/${proposalId}/${action}`);
  const card = (cardId: string) => getStmts().getKanbanCard.get(cardId) as KanbanCardRow;
  const comments = (cardId: string) =>
    (getStmts().getKanbanCardComments.all(cardId) as Array<{ content: string }>).map(
      (c) => c.content,
    );
  return {
    ...{ id, base, agentId, project, column, board, change, addRun, qaFail, review, defect, say },
    toolError,
    ...{ proposals, decide, card, comments },
  };
}
type Setup = Awaited<ReturnType<typeof setup>>;

/** A project with one proposal, from a rule a person asked for. */
async function withProposal() {
  const p = await setup();
  const { sessionId } = await p.change();
  p.say(sessionId, 'Never use moment. Make this a rule.');
  await triggers.sweep();
  const [proposal] = await p.proposals();
  return { ...p, sessionId, proposal: proposal! };
}

/** Sessions of the sentences stored for a project. */
const stored = (p: Pick<Setup, 'id'>) =>
  getDb()
    .prepare('SELECT session_id FROM chat_rules WHERE project_id = ? ORDER BY rowid')
    .pluck()
    .all(p.id);

/** Rows of the learning tables that contain a text. */
const copies = (p: Pick<Setup, 'id'>, text: string) =>
  ['chat_rules', 'check_proposal_runs', 'correction_checks'].flatMap((table) =>
    getDb()
      .prepare(`SELECT * FROM ${table} WHERE project_id = ?`)
      .all(p.id)
      .filter((row) => JSON.stringify(row).includes(text)),
  );

const attempts = (p: Pick<Setup, 'id'>) =>
  getDb()
    .prepare(
      `SELECT root_cause, status, model_ran, detail FROM check_proposal_runs
        WHERE project_id = ? ORDER BY rowid`,
    )
    .all(p.id) as Array<{
    root_cause: string;
    status: string;
    model_ran: number;
    detail: string | null;
  }>;

describe('QA failures', () => {
  it('proposes once a feature failed in two runs, with both as evidence', async () => {
    const p = await setup();
    const first = await p.change();
    p.qaFail(first, { title: 'Pay by card' });
    await triggers.sweep();
    expect(await p.proposals()).toEqual([]);
    const second = await p.change();
    p.qaFail(second, { title: 'Pay by invoice' });
    await triggers.sweep();
    const [proposal, ...others] = await p.proposals();
    expect(others).toEqual([]);
    expect(proposal).toMatchObject({
      ...{ trigger: 'qa_failure', status: 'proposed', checkKind: 'lint_rule' },
      draft: { title: DRAFT.title, mistake: DRAFT.mistake, check: DRAFT.check },
    });
    expect(proposal!.evidence.map((e) => [e.cardId, e.runId, e.sessionId, e.text])).toEqual([
      [first.cardId, first.runId, first.sessionId, 'QA case "Pay by card" failed.'],
      [second.cardId, second.runId, second.sessionId, 'QA case "Pay by invoice" failed.'],
    ]);
    expect(reflect).toHaveBeenCalledTimes(1);
  });

  it('knows a case without a feature by its title', async () => {
    const p = await setup();
    p.qaFail(await p.change(), { title: 'Pay by card', feature: null });
    p.qaFail(await p.change(), { title: 'pay by  Card', feature: null });
    p.qaFail(await p.change(), { title: 'Log in', feature: null });
    await triggers.sweep();
    expect((await p.proposals()).map((x) => x.evidence.length)).toEqual([2]);
  });

  it('does not count another round or retry of the same run, other features, passes or old failures', async () => {
    const p = await setup();
    const one = await p.change();
    p.qaFail(one, { at: now - 1 });
    p.qaFail(one);
    p.qaFail({ runId: p.addRun(one.cardId, one.sessionId, one.runId) });
    p.qaFail(await p.change(), { feature: 'search' });
    p.qaFail(await p.change(), { verdict: 'pass' });
    p.qaFail(await p.change(), { at: now - LEARNING_WINDOW_MS - 1 });
    await triggers.sweep();
    expect(await p.proposals()).toEqual([]);
    expect(reflect).not.toHaveBeenCalled();
  });
});

describe('QA runs that share a card or have none', () => {
  it('counts two runs of one card', async () => {
    const p = await setup();
    const one = await p.change();
    p.qaFail(one);
    p.qaFail({ runId: p.addRun(one.cardId, one.sessionId) });
    await triggers.sweep();
    expect((await p.proposals()).map((x) => x.evidence.map((e) => e.cardId))).toEqual([
      [one.cardId, one.cardId],
    ]);
  });

  it('counts runs without a card', async () => {
    const p = await setup();
    p.qaFail({ runId: p.addRun('', null) });
    p.qaFail({ runId: p.addRun('', null) });
    await triggers.sweep();
    expect((await p.proposals()).map((x) => x.evidence.map((e) => e.cardId))).toEqual([
      [null, null],
    ]);
  });
});

describe('review findings', () => {
  it('proposes once a category came up in one area on three cards', async () => {
    const p = await setup();
    p.review(await p.change());
    p.review(await p.change());
    p.review(await p.change(), 'security', 'lib/other/x.ts');
    p.review(await p.change(), 'performance');
    await triggers.sweep();
    expect(await p.proposals()).toEqual([]);
    p.review(await p.change(), 'security', 'src/pay/deep/er.ts');
    await triggers.sweep();
    const [proposal] = await p.proposals();
    expect(proposal).toMatchObject({ trigger: 'review_category' });
    expect(proposal!.evidence).toHaveLength(3);
    expect(reflect.mock.calls[0]![0].label).toBe('security findings in src/pay');
  });

  it('leaves findings without a category alone, and patterns a person already settled', async () => {
    const p = await setup();
    for (let i = 0; i < 3; i++) {
      const c = await p.change();
      p.review(c, 'uncategorized');
      p.review(c);
    }
    const { fingerprint } = getDb()
      .prepare(
        `SELECT fingerprint FROM finalize_review_findings WHERE project_id = ? AND category = 'security'`,
      )
      .get(p.id) as { fingerprint: string };
    getDb()
      .prepare('INSERT INTO finding_check_suggestion_dismissals VALUES (?, ?, NULL, 1)')
      .run(p.id, fingerprint);
    await triggers.sweep();
    expect(await p.proposals()).toEqual([]);
  });
});

describe('corrections in chat', () => {
  it('proposes when a similar one comes a second time', async () => {
    const p = await setup();
    const a = await p.change();
    p.say(a.sessionId, 'Nice. Never use moment here.');
    p.say(a.sessionId, 'Never push to main.');
    await triggers.sweep();
    expect(await p.proposals()).toEqual([]);
    p.say((await p.change()).sessionId, 'My secret plan is long. Please stop using moment.');
    await triggers.sweep();
    const [proposal, ...others] = await p.proposals();
    expect(others).toEqual([]);
    expect(proposal!.evidence.map((e) => e.text)).toEqual([
      'Never use moment here.',
      'Please stop using moment.',
    ]);
  });

  it('proposes at once when a rule is asked for', async () => {
    expect((await withProposal()).proposal).toMatchObject({ trigger: 'chat_correction' });
  });

  it('stores nothing while the reflector is off, and does not count what is old', async () => {
    const off = await setup({ enabled: false });
    off.say((await off.change()).sessionId, 'Never use moment. Make this a rule.');
    expect(stored(off)).toEqual([]);
    const on = await setup();
    const old = now - LEARNING_WINDOW_MS - 1;
    on.say((await on.change()).sessionId, 'Never use moment. Make this a rule.', old);
    await triggers.sweep();
    expect(reflect).not.toHaveBeenCalled();
  });

  it('does not add up the corrections of two projects', async () => {
    for (const p of [await setup(), await setup()]) {
      p.say((await p.change()).sessionId, 'Never use moment.');
    }
    await triggers.sweep();
    expect(reflect).not.toHaveBeenCalled();
  });
});

describe('how long corrections are kept', () => {
  it('deletes them after 30 days, also with the reflector off or the project gone from the list', async () => {
    const on = await setup();
    const off = await setup();
    for (const p of [on, off]) p.say((await p.change()).sessionId, 'Never use moment.');
    const { sessionId } = await on.change();
    getDb()
      .prepare(`INSERT INTO chat_rules VALUES (?, 'unlisted', ?, 'Never use moment.', 0, ?)`)
      .run(randomUUID(), sessionId, now);
    const unlisted = { id: 'unlisted' };

    now += LEARNING_WINDOW_MS;
    sweepChatRules(now);
    expect([on, off, unlisted].map((p) => stored(p).length)).toEqual([1, 1, 1]);

    off.project.reflector = { enabled: false };
    now += 1;
    sweepChatRules(now);
    expect([on, off, unlisted].map((p) => stored(p).length)).toEqual([0, 0, 0]);
  });

  it('deletes them in a second Hub too, and where the setting was off all along', async () => {
    const p = await setup();
    p.say((await p.change()).sessionId, 'Never use moment.');
    p.project.reflector = { enabled: false };
    vi.stubEnv('AGENT_HUB_PREVIEW', '1');
    runHubJob('chat-rule-retention', () => sweepChatRules(now));
    expect(stored(p)).toEqual([]);
  });

  it('deletes them, the quotes in proposals included, as soon as the setting is turned off', async () => {
    const other = await setup();
    other.say((await other.change()).sessionId, 'Never use moment.');
    const p = await withProposal();
    const patch = (reflector: unknown) =>
      request.patch(`/api/projects/${p.id}`).send({ reflector }).expect(200);
    await patch({ dailyCap: 4 });
    expect(stored(p)).toHaveLength(1);
    expect(p.proposal.evidence[0]!.text).toBe('Never use moment.');

    await patch({ enabled: false });
    expect(stored(p)).toEqual([]);
    expect(stored(other)).toHaveLength(1);
    expect(copies(p, 'Never use moment')).toEqual([]);
    const [kept] = await p.proposals();
    expect(kept).toMatchObject({ status: 'proposed', draft: p.proposal.draft });
    expect(kept!.evidence.map((e) => e.text)).toEqual([FORGOTTEN_QUOTE]);
  });

  it('keeps no quote in a proposal longer than the sentence, and does not propose it again', async () => {
    const p = await withProposal();
    now += LEARNING_WINDOW_MS / 2;
    p.say(p.sessionId, 'Please never use moment.');
    await triggers.sweep();
    now += LEARNING_WINDOW_MS / 2 + 1;
    sweepChatRules(now);
    sweepChatRules(now);
    await triggers.sweep();
    const [proposal, ...others] = await p.proposals();
    expect(others).toEqual([]);
    expect(proposal!.evidence.map((e) => e.text)).toEqual([
      FORGOTTEN_QUOTE,
      'Please never use moment.',
    ]);
    const attempts = getDb()
      .prepare('SELECT root_cause, model_ran FROM check_proposal_runs WHERE project_id = ?')
      .all(p.id);
    expect(attempts).toEqual([{ root_cause: '', model_ran: 1 }]);
    expect(reflect).toHaveBeenCalledTimes(1);
  });

  it('files nothing when the setting is turned off while the model runs', async () => {
    const p = await setup();
    p.say((await p.change()).sessionId, 'Never use moment. Make this a rule.');
    reflect.mockImplementationOnce(async () => {
      await request
        .patch(`/api/projects/${p.id}`)
        .send({ reflector: { enabled: false } })
        .expect(200);
      return { outcome: 'proposed', draft: DRAFT };
    });
    await triggers.sweep();
    expect(await p.proposals()).toEqual([]);
  });

  it('brings no quote back when the setting is turned off and on again while the model runs', async () => {
    const p = await setup();
    const { sessionId } = await p.change();
    p.say(sessionId, 'Never use moment. Make this a rule.');
    p.say(sessionId, 'Never eat glass. Make this a rule.');
    reflect.mockImplementationOnce(async () => {
      for (const enabled of [false, true]) {
        await request.patch(`/api/projects/${p.id}`).send({ reflector: { enabled } }).expect(200);
      }
      return { outcome: 'proposed', draft: DRAFT };
    });
    await triggers.sweep();
    expect(await p.proposals()).toEqual([]);
    // Nor does the one that was waiting its turn reach the model.
    expect(reflect).toHaveBeenCalledTimes(1);
    for (const text of ['moment', 'glass']) expect(copies(p, text)).toEqual([]);

    p.say(sessionId, 'Never use moment. Make this a rule.');
    await triggers.sweep();
    expect(await p.proposals()).toHaveLength(1);
  });

  describe('when an answer arrives after its sentences were deleted', () => {
    const LEAK = 'invalid JSON: Unexpected token in "Never use moment"';
    const ANSWERS: Array<[string, () => Promise<RootCauseReflection>]> = [
      ['a proposal', async () => ({ outcome: 'proposed', draft: { ...DRAFT, mistake: LEAK } })],
      ['a failure', async () => ({ outcome: 'failed', modelRan: true, detail: LEAK })],
      ['a malformed reply', async () => ({ outcome: 'malformed', modelRan: true, detail: LEAK })],
      ['a crash', () => Promise.reject(new Error(LEAK))],
    ];
    type Asked = Setup & { sessionId: string };
    const DELETIONS: Array<[string, (p: Asked) => unknown]> = [
      [
        'the setting is turned off',
        (p) =>
          request
            .patch(`/api/projects/${p.id}`)
            .send({ reflector: { enabled: false } })
            .expect(200),
      ],
      ['the session is deleted', (p) => getStmts().deleteSession.run(p.sessionId)],
      [
        'the session is archived',
        (p) => request.delete(`/api/sessions/${p.sessionId}`).expect(200),
      ],
      ['they are 30 days old', () => (now += LEARNING_WINDOW_MS + 1)],
      ['the project is removed', (p) => request.delete(`/api/projects/${p.id}`).expect(204)],
    ];
    const cases = DELETIONS.flatMap(([why, forget]) =>
      ANSWERS.map(([what, answer]) => ({ why, forget, what, answer })),
    );

    it.each(cases)('stores nothing of $what once $why', async ({ forget, answer }) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const p = await setup();
      const { sessionId } = await p.change();
      p.say(sessionId, 'Never use moment. Make this a rule.');
      let finish = () => {};
      reflect.mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => (finish = resolve));
        return answer();
      });
      const sweep = triggers.sweep();
      await vi.waitFor(() => expect(reflect).toHaveBeenCalledTimes(1));
      try {
        await forget({ ...p, sessionId });
      } finally {
        finish();
        await sweep;
      }
      sweepChatRules(now);

      expect(copies(p, 'moment')).toEqual([]);
      const cards = getDb()
        .prepare(
          `SELECT c.title FROM kanban_cards c JOIN kanban_boards b ON b.id = c.board_id
            WHERE b.project_id = ? AND c.labels LIKE '%proposed-check%'`,
        )
        .all(p.id);
      expect(cards).toEqual([]);
      expect(JSON.stringify(warn.mock.calls)).not.toContain('moment');
    });

    it('still counts the model run toward the limit of the day', async () => {
      const p = await setup();
      const { sessionId } = await p.change();
      p.say(sessionId, 'Never use moment. Make this a rule.');
      reflect.mockImplementationOnce(async () => {
        getStmts().deleteSession.run(sessionId);
        return { outcome: 'failed', modelRan: true, detail: LEAK };
      });
      await triggers.sweep();
      expect(attempts(p)).toEqual([
        { root_cause: '', status: 'discarded', model_ran: 1, detail: null },
      ]);
    });
  });

  it('clears what an attempt kept although its rule words are gone, and leaves a recent one', async () => {
    const p = await setup();
    const add = (rootCause: string) =>
      getDb()
        .prepare(
          `INSERT INTO check_proposal_runs
             (id, project_id, trigger_kind, root_cause, status, model_ran, evidence_at, detail, created_at)
           VALUES (?, ?, 'chat_correction', ?, 'failed', 1, ?, 'Never use moment', ?)`,
        )
        .run(randomUUID(), p.id, rootCause, now, now);
    add('');
    add('-moment');
    const details = () => attempts(p).map((a) => a.detail);
    sweepChatRules(now);
    expect(details()).toEqual([null, 'Never use moment']);
    sweepChatRules(now + LEARNING_WINDOW_MS + 1);
    expect(details()).toEqual([null, null]);
  });

  it('deletes them with their session, archived or deleted', async () => {
    const p = await setup();
    const [archived, deleted, open] = [await p.change(), await p.change(), await p.change()];
    for (const c of [archived, deleted, open]) p.say(c.sessionId, 'Never use moment.');
    getStmts().deleteSession.run(deleted.sessionId);
    expect(stored(p)).toEqual([archived.sessionId, open.sessionId]);
    await request.delete(`/api/sessions/${archived.sessionId}`).expect(200);
    sweepChatRules(now);
    expect(stored(p)).toEqual([open.sessionId]);
  });
});

describe('escaped defects', () => {
  it('proposes when a person confirms a link, without waiting for the timer', async () => {
    const p = await setup();
    const c = await p.change();
    now = Date.now();
    const linkId = p.defect(c, { confidence: 'medium' });
    emitEscapedDefect({ type: 'created', link: getLink(getDb(), linkId) });
    await triggers.settled();
    expect(await p.proposals()).toEqual([]);
    now = Date.now() + 1000;
    await request
      .post(`${p.base}/board/cards/${c.cardId}/escaped-defects/${linkId}/confirm`)
      .expect(200);
    await triggers.settled();
    const [proposal] = await p.proposals();
    expect(proposal).toMatchObject({ trigger: 'escaped_defect' });
    expect(proposal!.evidence).toMatchObject([{ ref: `defect:${linkId}`, cardId: c.cardId }]);
    expect(proposal!.evidence[0]!.text).toContain('Charged twice');
  });

  it('proposes for a new link of high confidence, and adds the next one of the feature', async () => {
    const p = await setup();
    const link = () => async (feature?: string) => {
      const id = p.defect(await p.change(), feature ? { feature } : {});
      emitEscapedDefect({ type: 'created', link: getLink(getDb(), id) });
      await triggers.settled();
    };
    await link()();
    await link()();
    expect((await p.proposals()).map((x) => x.evidence.length)).toEqual([2]);
    await link()('search');
    expect((await p.proposals()).map((x) => x.evidence.length)).toEqual([1, 2]);
  });
});

describe('tool errors', () => {
  it('proposes once agents reported the same one in three sessions', async () => {
    const p = await setup();
    const [a, b, c] = [await p.change(), await p.change(), await p.change()];
    for (const { cardId, sessionId } of [a, b, c]) {
      getDb().prepare('UPDATE kanban_cards SET session_id = ? WHERE id = ?').run(sessionId, cardId);
    }
    p.toolError(
      a.sessionId,
      `Connection refused by the test database in /w/session-${a.sessionId}/db`,
    );
    p.toolError(a.sessionId);
    p.toolError(
      b.sessionId,
      `Connection refused by the test database in /w/session-${b.sessionId}/db`,
    );
    await triggers.sweep();
    expect(await p.proposals()).toEqual([]);
    now += 60_000;
    p.toolError(c.sessionId, 'connection refused by the test database', { tool: 'bash' });
    await triggers.sweep();
    const [proposal, ...others] = await p.proposals();
    expect(others).toEqual([]);
    expect(proposal).toMatchObject({ trigger: 'tool_error', status: 'proposed' });
    expect(proposal!.evidence.map((e) => [e.cardId, e.sessionId])).toEqual(
      [a, b, c].map((x) => [x.cardId, x.sessionId]),
    );
    expect(reflect.mock.calls[0]![0].label).toBe(
      'the tool bash fails: connection refused by the test database',
    );

    p.toolError((await p.change()).sessionId);
    await triggers.sweep();
    expect((await p.proposals()).map((x) => x.evidence.length)).toEqual([4]);
    expect(reflect).toHaveBeenCalledTimes(1);
  });

  it('counts no Hub warnings, settled, old or unrelated errors, and none without a live session', async () => {
    const p = await setup();
    const session = async () => (await p.change()).sessionId;
    p.toolError(await session());
    p.toolError(await session());
    p.toolError(await session(), undefined, { reportedBy: 'hub' });
    p.toolError(await session(), undefined, { resolution: 'duplicate' });
    p.toolError(await session(), undefined, { resolution: 'preexisting' });
    p.toolError(await session(), undefined, { at: now - LEARNING_WINDOW_MS - 1000 });
    p.toolError(await session(), undefined, { tool: 'gh' });
    p.toolError(await session(), 'No space left on device');
    p.toolError(null);
    const gone = await session();
    p.toolError(gone);
    getDb().prepare("UPDATE sessions SET deleted_at = datetime('now') WHERE id = ?").run(gone);
    await triggers.sweep();
    expect(reflect).not.toHaveBeenCalled();
  });

  it('does not ask again in other words when the model found nothing, and keeps no secrets', async () => {
    const p = await setup();
    reflect.mockResolvedValue({ outcome: 'nothing', modelRan: true });
    const secret = `ghp_${'a1B2'.repeat(9)}`;
    for (let i = 0; i < 3; i++) {
      p.toolError((await p.change()).sessionId, `Push of the release branch refused for ${secret}`);
    }
    await triggers.sweep();
    expect(reflect).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(reflect.mock.calls)).not.toContain(secret);
    expect(copies(p, secret)).toEqual([]);
    getDb()
      .prepare(
        'DELETE FROM tool_errors WHERE rowid = (SELECT MIN(rowid) FROM tool_errors WHERE project_id = ?)',
      )
      .run(p.id);
    p.toolError((await p.change()).sessionId, 'Push of release branch refused', { at: now });
    now += 60 * 60 * 1000;
    await triggers.sweep();
    expect(reflect).toHaveBeenCalledTimes(1);
  });
});

describe('one proposal per root cause', () => {
  it('adds what happens later to it, with one comment, and asks the model no more', async () => {
    const p = await withProposal();
    const cardId = p.proposal.card!.id;
    p.say(p.sessionId, 'Do not use moment!');
    p.say(p.sessionId, 'Never use moment');
    await triggers.sweep();
    await triggers.sweep();
    const [proposal, ...others] = await p.proposals();
    expect(others).toEqual([]);
    expect(proposal!.evidence).toHaveLength(3);
    expect(p.comments(cardId)).toEqual([
      expect.stringContaining('On hold until a person approves'),
      expect.stringMatching(/^It happened again/),
    ]);
    expect(reflect).toHaveBeenCalledTimes(1);

    await p.decide(p.proposal.id, 'approve').expect(200);
    p.say(p.sessionId, 'Stop using moment');
    await triggers.sweep();
    expect((await p.proposals()).map((x) => [x.status, x.evidence.length])).toEqual([
      ['started', 4],
    ]);
  });

  it('leaves a dismissed one alone for 90 days, then counts only what is new', async () => {
    const p = await withProposal();
    now = Date.now();
    await p.decide(p.proposal.id, 'dismiss').expect(200);
    const say = () => p.say(p.sessionId, 'Never use moment. Make this a rule.');
    now += DISMISSED_QUIET_MS - DAY;
    say();
    await triggers.sweep();
    expect(await p.proposals('proposed')).toEqual([]);
    now += 2 * DAY;
    say();
    await triggers.sweep();
    expect(await p.proposals('proposed')).toHaveLength(1);
  });

  it('proposes again when it comes back after the check shipped', async () => {
    const p = await withProposal();
    getDb()
      .prepare(`UPDATE correction_checks SET status = 'shipped', shipped_at = ? WHERE id = ?`)
      .run(now + 1, p.proposal.id);
    now += 2 * DAY;
    await triggers.sweep();
    expect(await p.proposals()).toHaveLength(1);
    p.say(p.sessionId, 'Never use moment. Make this a rule.');
    await triggers.sweep();
    expect((await p.proposals()).map((x) => [x.status, x.evidence.length])).toEqual([
      ['proposed', 1],
      ['shipped', 1],
    ]);
  });
});

describe('model runs', () => {
  const askFor = async (p: Setup, rules: string[]) => {
    const { sessionId } = await p.change();
    for (const rule of rules) p.say(sessionId, `Never ${rule}. Make this a rule.`);
  };
  const RULES = ['eat glass', 'juggle knives', 'pet tigers', 'swim upstream', 'drink ink'];

  it(`stops after ${LEARNING_RUNS_PER_DAY} a day and goes on the next day`, async () => {
    const p = await setup();
    await askFor(p, RULES);
    await triggers.sweep();
    await triggers.sweep();
    expect(reflect).toHaveBeenCalledTimes(LEARNING_RUNS_PER_DAY);
    now += DAY;
    await triggers.sweep();
    expect(await p.proposals()).toHaveLength(RULES.length);
  });

  it("stays inside the project's own limit, which failed sessions use too", async () => {
    const p = await setup({ enabled: true, dailyCap: 2 });
    const at = new Date(now).toISOString();
    getDb()
      .prepare(
        `INSERT INTO reflector_runs (id, project_id, session_id, trigger_kind, status, model_ran, created_at, updated_at)
         VALUES (?, ?, 's', 'fix_no_progress', 'nothing', 1, ?, ?)`,
      )
      .run(randomUUID(), p.id, at, at);
    await askFor(p, RULES);
    await triggers.sweep();
    expect(reflect).toHaveBeenCalledTimes(1);
  });

  it('asks again only after something new happened when the model had no answer', async () => {
    const p = await setup();
    reflect.mockResolvedValue({ outcome: 'nothing', modelRan: true });
    await askFor(p, ['eat glass']);
    await triggers.sweep();
    now += 2 * DAY;
    await triggers.sweep();
    expect(reflect).toHaveBeenCalledTimes(1);
    await askFor(p, ['eat glass']);
    await triggers.sweep();
    expect(reflect).toHaveBeenCalledTimes(2);
    expect(await p.proposals()).toEqual([]);
  });

  it('tries a failed run again a day later, and one without an engine at once', async () => {
    const p = await setup();
    await askFor(p, ['eat glass']);
    reflect.mockResolvedValueOnce({ outcome: 'no_engine', modelRan: false });
    await triggers.sweep();
    reflect.mockRejectedValueOnce(new Error('crashed'));
    await triggers.sweep();
    await triggers.sweep();
    expect(reflect).toHaveBeenCalledTimes(2);
    now += DAY;
    await triggers.sweep();
    expect(await p.proposals()).toHaveLength(1);
  });

  it('keeps and logs what kind of failure it was, and no text of the model or an exception', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const p = await setup();
    await askFor(p, ['eat glass', 'juggle knives', 'pet tigers']);
    const detail = 'Unexpected token in "Never eat glass"';
    reflect
      .mockResolvedValueOnce({ outcome: 'malformed', modelRan: true, detail })
      .mockResolvedValueOnce({ outcome: 'failed', modelRan: false, detail })
      .mockRejectedValueOnce(new Error(detail));
    await triggers.sweep();
    expect(attempts(p).map((a) => [a.status, a.model_ran, a.detail])).toEqual([
      ['malformed', 1, 'The reply did not have the requested form.'],
      ['failed', 0, 'The model run could not be started.'],
      ['failed', 1, 'The model run failed.'],
    ]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('glass');
    expect(warn).toHaveBeenCalledTimes(3);
  });

  it('proposes nothing in a second Hub, with the reflector off, or while the project is paused', async () => {
    const p = await setup();
    await askFor(p, ['eat glass']);
    vi.stubEnv('AGENT_HUB_PREVIEW', '1');
    expect(runHubJob('learning-triggers', () => 'started')).toBeUndefined();
    await triggers.sweep();
    vi.unstubAllEnvs();
    p.project.reflector = { enabled: false };
    await triggers.sweep();
    p.project.reflector = { enabled: true };
    p.project.autonomy = { enabled: true, paused: true } as Project['autonomy'];
    await triggers.sweep();
    expect(reflect).not.toHaveBeenCalled();
    delete p.project.autonomy;
    await triggers.sweep();
    expect(reflect).toHaveBeenCalledTimes(1);
  });
});

describe('the card', () => {
  const refusal = (p: Setup, cardId: string, startedByPerson = false) => {
    const card = p.card(cardId);
    const epic = { id: card.epic_id, board_id: card.board_id } as KanbanEpicRow;
    return cardStartRefusal(card, epic, p.column('To Do'), { startedByPerson })?.code ?? null;
  };
  const assign = (p: Setup, cardId: string) =>
    request.post(`${p.base}/board/cards/${cardId}/assign`).send({ agentId: 'no-such-agent' });

  it('is on hold until a person approves, and is then ordinary work', async () => {
    const p = await withProposal();
    const cardId = p.proposal.card!.id;
    expect(p.card(cardId)).toMatchObject({
      title: 'Proposed check: A person gave the same correction again, or asked for a rule',
      labels: 'proposed-check,hold',
      ...{ assignee: null, session_id: null, epic_id: null, column_id: p.column('To Do') },
    });
    // Taking the label off does not release it.
    getDb().prepare('UPDATE kanban_cards SET labels = NULL WHERE id = ?').run(cardId);
    expect(refusal(p, cardId)).toBe('held');
    expect(refusal(p, cardId, true)).toBe('held');
    expect((await assign(p, cardId).expect(409)).body.code).toBe('check_needs_approval');

    getDb()
      .prepare(`UPDATE kanban_cards SET labels = 'proposed-check,hold' WHERE id = ?`)
      .run(cardId);
    const { body } = await p.decide(p.proposal.id, 'approve').expect(200);
    expect(body).toMatchObject({ status: 'started', card: { id: cardId } });
    expect(p.card(cardId)).toMatchObject({
      ...{ title: 'Add a check: Forbid the thing', labels: 'proposed-check' },
      description: expect.stringContaining('correction-to-check'),
    });
    expect(refusal(p, cardId)).toBeNull();
    await assign(p, cardId).expect(404);
    await p.decide(p.proposal.id, 'dismiss').expect(409);
  });

  it('keeps what a person wrote on it when it is approved', async () => {
    const p = await withProposal();
    const cardId = p.proposal.card!.id;
    getDb()
      .prepare(`UPDATE kanban_cards SET title = 'Mine', description = 'My notes' WHERE id = ?`)
      .run(cardId);
    await p.decide(p.proposal.id, 'approve').expect(200);
    const { title, description } = p.card(cardId);
    expect(title).toBe('Mine');
    expect(description).toMatch(/^The Hub proposed this check[\s\S]*My notes$/);
  });

  it('is cancelled by a dismissal', async () => {
    const p = await withProposal();
    await p.decide(p.proposal.id, 'dismiss').expect(200);
    const { columns } = await p.board();
    expect(columns.find((c) => c.id === p.card(p.proposal.card!.id).column_id)?.name).toBe(
      'Cancelled',
    );
  });

  it('is filed again when it was deleted before the approval', async () => {
    const p = await withProposal();
    getStmts().deleteKanbanCard.run(p.proposal.card!.id);
    const { body } = await p.decide(p.proposal.id, 'approve').expect(200);
    expect(p.card((body as CheckProposal).card!.id).labels).toBe('proposed-check');
  });

  it('joins the signals epic, unless that is running', async () => {
    const p = await setup();
    const epic = (await request.post(`${p.base}/board/epics`).send({ name: 'E', color: '#6366F1' }))
      .body as { id: string };
    p.project.signals = { ...signalSettings(null), epicId: epic.id };
    const { sessionId } = await p.change();
    const propose = async (rule: string) => {
      p.say(sessionId, `Never ${rule}. Make this a rule.`);
      await triggers.sweep();
      return p.card((await p.proposals())[0]!.card!.id).epic_id;
    };
    expect(await propose('eat glass')).toBe(epic.id);
    getDb().prepare('UPDATE kanban_epics SET autonomous = 1 WHERE id = ?').run(epic.id);
    now += 1;
    expect(await propose('juggle knives')).toBeNull();
  });
});

describe('who may decide', () => {
  it('refuses agents, who may read', async () => {
    const p = await withProposal();
    for (const action of ['approve', 'dismiss'] as const) {
      const res = await p.decide(p.proposal.id, action).set('x-agent-hub-session-id', p.sessionId);
      expect([res.status, res.body.code]).toEqual([403, 'person_only']);
    }
    const read = await request
      .get(`${p.base}/check-proposals`)
      .set('x-agent-hub-session-id', p.sessionId)
      .expect(200);
    expect(read.body.proposals).toMatchObject([{ id: p.proposal.id, status: 'proposed' }]);
  });

  it('knows no proposal of another project', async () => {
    const p = await withProposal();
    const other = await setup();
    await other.decide(p.proposal.id, 'approve').expect(404);
  });
});

describe('correction checks and counts', () => {
  it('shows a proposal among the checks once approved, and ships it with its card', async () => {
    const p = await withProposal();
    expect(listCorrectionChecks(p.id)).toEqual([]);
    const quality = () => request.get(`${p.base}/stats/quality`).expect(200);
    expect((await quality()).body.corrections).toMatchObject({ started_total: 0 });
    await p.decide(p.proposal.id, 'approve').expect(200);
    expect(listCorrectionChecks(p.id)).toMatchObject([{ status: 'started', session_id: null }]);
    expect((await quality()).body.corrections).toMatchObject({ started_total: 1 });

    const { sessionId } = p;
    const branch = `b-${sessionId}`;
    getDb().prepare('UPDATE sessions SET worktree_branch = ? WHERE id = ?').run(branch, sessionId);
    getDb()
      .prepare('UPDATE kanban_cards SET session_id = ? WHERE id = ?')
      .run(sessionId, p.proposal.card!.id);
    await request
      .patch(`/api/sessions/${sessionId}/correction-check`)
      .send({ ruleName: 'no-moment' })
      .expect(200);
    const mergedAt = Date.now() + 1000;
    getDb()
      .prepare(
        `INSERT INTO pull_requests (id, project_id, number, title, head_branch, base_branch,
           head_sha, status, author, created_at, updated_at, merged_at)
         VALUES (?, ?, 1, 't', ?, 'main', 'h', 'merged', 'a', 1, 1, ?)`,
      )
      .run(randomUUID(), p.id, branch, mergedAt);
    observeBroadcastForCorrectionChecks(
      { type: 'native_pr_update', action: 'merged', projectId: p.id },
      { findProject, getSession: (id) => getStmts().getSession.get(id) as SessionRow },
    );
    expect(await p.proposals()).toMatchObject([{ status: 'shipped' }]);
    expect(listCorrectionChecks(p.id)).toMatchObject([
      { status: 'shipped', session_id: sessionId, rule_name: 'no-moment', shipped_at: mergedAt },
    ]);
  });

  it('closes an approved one whose card was cancelled', async () => {
    const p = await withProposal();
    await p.decide(p.proposal.id, 'approve').expect(200);
    getStmts().deleteKanbanCard.run(p.proposal.card!.id);
    await triggers.sweep();
    expect(await p.proposals()).toMatchObject([{ status: 'dismissed' }]);
    expect(reflect).toHaveBeenCalledTimes(1);
  });

  it('counts each step when it happened, per trigger', async () => {
    const p = await withProposal();
    p.qaFail(await p.change());
    p.qaFail(await p.change());
    await triggers.sweep();
    await p.decide(p.proposal.id, 'approve').expect(200);
    const qa = (await p.proposals('proposed'))[0]!;
    await p.decide(qa.id, 'dismiss').expect(200);
    const stats = async (query = '') =>
      (await request.get(`${p.base}/stats/check-proposals${query}`).expect(200))
        .body as CheckProposalStats;
    const none = { made: 0, approved: 0, dismissed: 0, shipped: 0 };
    expect(await stats()).toEqual({
      ...{ made: 2, approved: 1, dismissed: 1, shipped: 0 },
      byTrigger: {
        qa_failure: { ...none, made: 1, dismissed: 1 },
        chat_correction: { ...none, made: 1, approved: 1 },
        ...{ review_category: none, escaped_defect: none, tool_error: none },
      },
    });
    const day = (at: number) => new Date(at).toISOString();
    expect(await stats(`?since=${day(NOW)}&until=${day(NOW)}`)).toMatchObject({ made: 2 });
    expect(await stats(`?until=${day(NOW - 1)}`)).toMatchObject(none);
    await request.get(`${p.base}/stats/check-proposals?since=yesterday`).expect(400);
  });

  it('goes with the project', async () => {
    const p = await withProposal();
    deleteProjectScopedRows(getStmts(), p.project);
    for (const table of ['correction_checks', 'chat_rules', 'check_proposal_runs']) {
      const rows = getDb().prepare(`SELECT 1 FROM ${table} WHERE project_id = ?`).all(p.id);
      expect(rows, table).toEqual([]);
    }
  });
});

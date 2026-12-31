/**
 * The project "Pottery Studio", which keeps making the same mistakes: one proposed
 * check of each trigger waits for a person, one is approved and one is dismissed.
 *
 * The history is written as rows, and the proposals come from the real pass over
 * it, with the answers of the model written here. A preview proposes nothing by
 * itself.
 *
 * Next to it two projects whose proposal quotes a chat correction from 40 days ago
 * and one from 5 days ago, for the job that deletes old quotes: "Old quotes, setting
 * on" and "Old quotes, setting off". They are seeded with every quote in place, and
 * the job's next run (every 20 minutes) deletes what it should.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { noteChatRule } from '../chat-rules.js';
import {
  approveCheckProposal,
  dismissCheckProposal,
  listCheckProposals,
} from '../check-proposals.js';
import { getDb, getStmts } from '../db.js';
import { recordReviewRound } from '../finalize/review-history.js';
import { LEARNING_RUNS_PER_DAY, runLearningTriggers } from '../learning-triggers.js';
import type { CheckDraft } from '../reflector.js';
import { saveProjects } from '../project-model.js';
import { insertLink } from '../signals/escaped-defect-store.js';
import { writeToolError } from '../tool-errors.js';
import type { RouteDeps } from '../types.js';
import { createCheckout } from './bulk/create-hub.js';
import { insertFixtureRun } from './qa-rows.js';
import type { HubRequest } from './seed.js';

export const CHECK_PROPOSALS_PROJECT_ID = 'pottery-studio';
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

const FEATURES = `version: 1
features:
  - id: booking
    name: Course booking
    route: /courses
    steps: [Open Courses, Pick a date and press Book]
    proof: [The booking shows under My courses]
    paths: [src/booking/**]
  - id: vouchers
    name: Vouchers
    route: /vouchers
    steps: [Open Vouchers and enter a code]
    proof: [The discount shows]
    paths: [src/vouchers/**]
`;

const CARDS = [
  'Book two seats at once',
  'Show the free seats of a course',
  'Send a reminder before a course',
  'Redeem a voucher',
] as const;

/** What the model would answer, by a word of the root cause. The first match counts. */
const ANSWERS: Array<[about: string, draft: CheckDraft]> = [
  [
    'the tool kiln-db fails',
    {
      checkKind: 'test',
      title: 'The setup script starts the kiln database',
      mistake: 'Sessions run the database tests before the kiln database is up, and are refused.',
      check: 'A test that runs the setup script and fails when the kiln database does not answer.',
    },
  ],
  [
    'QA cases of the feature Course booking',
    {
      checkKind: 'qa_case',
      title: 'Booking the last seat from two windows',
      mistake:
        'Changes to the booking page forget that someone else can take a seat meanwhile, so a full course still takes bookings.',
      check:
        'A QA case that opens a course with one free seat in two windows and books in both. The second booking has to be refused with a message.',
    },
  ],
  [
    'tests findings',
    {
      checkKind: 'lint_rule',
      title: 'Booking modules need a test file',
      mistake: 'New modules under src/booking arrive without a test, and review asks for one.',
      check:
        'A script that fails when a file under src/booking has no test file next to it, and names the file to add.',
    },
  ],
  [
    'date-fns',
    {
      checkKind: 'lint_rule',
      title: 'No moment imports',
      mistake: 'Agents import moment for dates, although the project uses date-fns.',
      check: 'A lint rule that forbids importing moment and says to use date-fns.',
    },
  ],
  [
    'cents',
    {
      checkKind: 'type',
      title: 'Prices are a Cents type',
      mistake: 'Prices are passed as euros in some places and as cents in others.',
      check: 'A branded Cents type for every price, so that a plain number does not compile.',
    },
  ],
  [
    'security',
    {
      checkKind: 'lint_rule',
      title: 'Voucher queries take parameters',
      mistake: 'Voucher queries are put together from text, and review finds it each time.',
      check: 'A lint rule that forbids template strings in db.query under src/vouchers.',
    },
  ],
  [
    'vouchers',
    {
      checkKind: 'test',
      title: 'A voucher is redeemed once',
      mistake: 'A voucher could be redeemed twice when the button was pressed quickly.',
      check: 'A test that redeems the same code twice at the same moment and expects one success.',
    },
  ],
];
const APPROVED = 'Prices are a Cents type';
const DISMISSED = 'Voucher queries take parameters';

/** Returns false when an earlier boot added the project. */
export async function seedFixtureCheckProposals(opts: {
  request: HubRequest;
  dataDir: string;
  deps: RouteDeps;
  projectId?: string;
}): Promise<boolean> {
  const { request, deps, projectId = CHECK_PROPOSALS_PROJECT_ID } = opts;
  if (deps.findProject(projectId)) return false;
  const post = async <T>(url: string, json: unknown): Promise<T> => {
    const res = await request('POST', url, { json });
    if (res.status >= 300) {
      throw new Error(`Preview fixture: POST ${url} answered ${res.status}`);
    }
    return res.body as T;
  };
  const cwd = path.join(opts.dataDir, 'fixture-checkouts', projectId);
  createCheckout(cwd, 'Pottery Studio');
  mkdirSync(path.join(cwd, '.agent-hub'), { recursive: true });
  writeFileSync(path.join(cwd, '.agent-hub/features.yaml'), FEATURES);
  await post('/api/projects', { id: projectId, name: 'Pottery Studio', cwd, color: '#b45309' });
  const agentId = `${projectId}-dev`;
  await post('/api/agents', {
    ...{ id: agentId, projectId, name: 'Studio Dev', role: 'dev', engine: 'claude-code' },
  });
  const project = deps.findProject(projectId)!;
  project.reflector = { enabled: true };

  const now = Date.now();
  const db = getDb();
  const s = getStmts();
  const board = await request('GET', `/api/projects/${projectId}/board`);
  const { columns } = board.body as { columns: Array<{ id: string; name: string }> };
  const done = columns.find((c) => c.name === 'Done')!.id;
  const built: Array<{ cardId: string; sessionId: string; runId: string; at: number }> = [];
  for (const [i, title] of CARDS.entries()) {
    const sessionId = randomUUID();
    s.createSession.run(sessionId, agentId, title, 'claude-code', 'sonnet', 0, 0, 1);
    const { id: cardId } = await post<{ id: string }>(`/api/projects/${projectId}/board/cards`, {
      ...{ title, columnId: done, session_id: sessionId },
    });
    const at = now - (12 - i) * DAY;
    const run = insertFixtureRun({
      ...{ projectId, sessionId, ownerId: null, headSha: `${i}`.repeat(40) },
      ...{ branch: `agent-hub/${agentId}/session-${i}`, startedAt: at - HOUR, endedAt: at },
    });
    built.push({ cardId, sessionId, runId: run.id, at });
  }

  const finding = (category: string, file: string, body: string) => ({
    ...{ category, file_path: file, body, line_start: 12, line_end: 14 },
  });
  const [seats, free, reminder, voucher] = built as [
    (typeof built)[0],
    (typeof built)[0],
    (typeof built)[0],
    (typeof built)[0],
  ];
  for (const [i, { cardId, sessionId, runId, at }] of [seats, free, reminder].entries()) {
    const module = ['seats', 'availability', 'reminder'][i];
    recordReviewRound(s, {
      ...{ runId, projectId, cardId, sessionId, verdict: 'changes_requested', loopRound: 1 },
      now: at,
      findings: [
        finding('tests', `src/booking/${module}.ts`, `${module}.ts has no test.`),
        finding(
          'security',
          `src/vouchers/${module}.ts`,
          'The code is put into the query as text instead of a parameter.',
        ),
      ],
    });
  }

  for (const [i, { runId, at }] of [seats, free].entries()) {
    const planId = randomUUID();
    const caseId = randomUUID();
    db.prepare(
      `INSERT INTO qa_plans (id, project_id, title, target_url, kind) VALUES (?, ?, ?, '', 'finalize')`,
    ).run(planId, projectId, CARDS[i]);
    db.prepare(
      `INSERT INTO qa_cases (id, plan_id, title, feature_id) VALUES (?, ?, ?, 'booking')`,
    ).run(caseId, planId, i === 0 ? 'Book two seats of a full course' : 'A full course says so');
    db.prepare(
      `INSERT INTO finalize_qa_rounds (run_id, recorded_at, project_id, progress) VALUES (?, ?, ?, ?)`,
    ).run(
      ...([runId, at, projectId] as const),
      JSON.stringify({
        cases: [
          {
            ...{ caseId, number: 1, steps: '', expected: '' },
            title: i === 0 ? 'Book two seats of a full course' : 'A full course says so',
            attempts: [{ qaRunId: randomUUID(), verdict: 'fail' }],
          },
        ],
      }),
    );
  }

  const say = (sessionId: string, daysAgo: number, content: string): void => {
    const id = randomUUID();
    s.addMessage.run(id, sessionId, 'user', content, null, null, null, null, null, null, null);
    noteChatRule(project, { id, sessionId, content }, now - daysAgo * DAY);
  };
  say(free.sessionId, 9, 'The page looks good. Never use moment here, use date-fns.');
  say(reminder.sessionId, 8, 'Please never use moment, use date-fns.');
  say(voucher.sessionId, 7, 'Always store prices in cents. Make this a rule.');

  for (const [i, { sessionId, at }] of [seats, free, reminder].entries()) {
    const time = new Date(at).toISOString();
    const summary = `Connection refused by the kiln database on port 5433${i === 2 ? ' again' : ''}`;
    writeToolError(`TOOL_ERROR | ${time} | kiln-db | npm run test:db | exit 1 | ${summary}`, {
      ...{ projectId, sessionId, agentId, reportedBy: 'agent' },
    });
    // The Hub's own warning, which must not become a proposal.
    writeToolError(`TOOL_ERROR | ${time} | spawn-prompt | argv-cap-trim | warn | Prompt cut`, {
      ...{ projectId, sessionId, agentId },
    });
  }

  insertLink(db, {
    ...{ id: randomUUID(), project_id: projectId, defect_kind: 'signal_card' },
    ...{ defect_id: randomUUID(), defect_card_id: null },
    ...{ defect_title: 'Log issue: Voucher redeemed twice', defect_seen_at: now - 4 * DAY },
    ...{ evidence: '{}', cause_card_id: voucher.cardId, cause_pr_url: null },
    ...{ cause_run_id: voucher.runId, cause_session_id: voucher.sessionId },
    ...{ cause_agent_id: agentId, cause_merged_at: voucher.at },
    ...{ cause_files: '["src/vouchers/redeem.ts"]', cause_features: '["vouchers"]' },
    ...{ matched_by: 'release_path', confidence: 'high', state: 'unconfirmed' },
    ...{ decided_by_user_id: null, decided_at: null, proposed_case: null, proposed_as: null },
    created_at: now - 4 * DAY,
  });

  const passes = Math.ceil(ANSWERS.length / LEARNING_RUNS_PER_DAY);
  for (let daysAgo = passes; daysAgo > 0; daysAgo--) {
    await runLearningTriggers(
      {
        ...deps,
        mayRun: () => true,
        now: () => now - daysAgo * DAY,
        reflect: async ({ label }) => {
          const draft = ANSWERS.find(([about]) => label.includes(about))?.[1];
          return draft ? { outcome: 'proposed', draft } : { outcome: 'nothing', modelRan: false };
        },
      },
      projectId,
    );
  }
  for (const { id, draft } of listCheckProposals(s, projectId, () => true)) {
    const decision = { project, id, userId: null, mayRead: () => true };
    const title = draft?.title;
    if (title === APPROVED) approveCheckProposal(deps, decision);
    if (title === DISMISSED) dismissCheckProposal(deps, decision);
  }
  return true;
}

const OLD_QUOTES = [
  { id: 'old-quotes-setting-on', name: 'Old quotes, setting on', enabled: true },
  { id: 'old-quotes-setting-off', name: 'Old quotes, setting off', enabled: false },
];
const QUOTES: Array<[daysAgo: number, text: string]> = [
  [40, 'Never use moment, use date-fns. Make this a rule.'],
  [5, 'Please never use moment, use date-fns.'],
];

/** Skips a project that an earlier boot added. */
export async function seedFixtureOldChatQuotes(opts: {
  request: HubRequest;
  dataDir: string;
  deps: RouteDeps;
}): Promise<void> {
  const { request, dataDir, deps } = opts;
  const now = Date.now();
  const draft = ANSWERS.find(([about]) => about === 'date-fns')![1];
  for (const { id: projectId, name, enabled } of OLD_QUOTES) {
    if (deps.findProject(projectId)) continue;
    const cwd = path.join(dataDir, 'fixture-checkouts', projectId);
    createCheckout(cwd, name);
    const agentId = `${projectId}-dev`;
    for (const [url, json] of [
      ['/api/projects', { id: projectId, name, cwd, color: '#0f766e' }],
      ['/api/agents', { id: agentId, projectId, name: 'Dev', role: 'dev', engine: 'claude-code' }],
    ] as const) {
      const res = await request('POST', url, { json });
      if (res.status >= 300) {
        throw new Error(`Preview fixture: POST ${url} answered ${res.status}`);
      }
    }
    const project = deps.findProject(projectId)!;
    project.reflector = { enabled: true };
    for (const [daysAgo, content] of QUOTES) {
      const [id, sessionId] = [randomUUID(), randomUUID()];
      const s = getStmts();
      s.createSession.run(sessionId, agentId, 'Show dates', 'claude-code', 'sonnet', 0, 0, 1);
      s.addMessage.run(id, sessionId, 'user', content, null, null, null, null, null, null, null);
      noteChatRule(project, { id, sessionId, content }, now - daysAgo * DAY);
      // The first pass proposes the check, the second adds the later quote to it.
      await runLearningTriggers(
        {
          ...deps,
          mayRun: () => true,
          now: () => now - daysAgo * DAY + HOUR,
          reflect: async () => ({ outcome: 'proposed', draft }),
        },
        projectId,
      );
    }
    // Not through the settings, which would delete the quotes at once.
    project.reflector = { enabled };
    saveProjects();
  }
}

/**
 * The Agent Hub project the session preview boots with, so an agent verifying
 * a change in the preview has a project, agents, a board, a wiki and session
 * history to look at instead of an empty Hub.
 *
 * Rows use the column names of the live tables. `preview-fixture.test.ts`
 * fails when a column named here no longer exists, so a schema change that
 * would silently drop fixture data has to update this file too.
 *
 * Times are minutes before the seed runs, so the fixture never looks stale.
 */

import { BROWSER_DIALOG_SESSIONS } from './browser-dialog-page.js';
export interface FixtureAgent {
  /** Appended to the project id: `<projectId>-<key>`. */
  key: string;
  name: string;
  role: string;
  color: string;
  systemPrompt: string;
}

export interface FixtureToolCall {
  tool: string;
  input: Record<string, unknown>;
  output: string;
}

export interface FixtureMessage {
  role: 'user' | 'assistant';
  content: string;
  minutesAgo: number;
  tools?: FixtureToolCall[];
}

export interface FixtureSession {
  key: string;
  agent: string;
  name: string;
  messages: FixtureMessage[];
}

/** The plan and the finding card of old-qa-data.ts. */
export const OLD_QA_PLAN_ID = 'fixture-old-plan-with-finding';
export const OLD_QA_FINDING_TITLE = 'Long card titles are cut off on a phone';

/** The session of rebase-conflict.ts, and the checklist line its commit writes. */
export const REBASE_CONFLICT_SESSION_NAME = 'Read the newest incidents first in the checklist';
export const CHECKLIST_FIRST_IN_SESSION = 'Read the newest incidents first.';

/** Sessions of clean-merge.ts: what a base that moved without a conflict leads to. */
export const CLEAN_MERGE_PUSH_SESSION_NAME = 'Explain the card colors in the docs';
export const CLEAN_MERGE_CLASH_SESSION_NAME = 'Require a schedule for every background job';
export const CLEAN_MERGE_REFUSED_SESSION_NAME = 'Sort the epic list by last change';

/** Sessions of acceptance-cases.ts: one waits for approval, one the Hub approved. */
export const CASES_TO_APPROVE_SESSION_NAME = 'Warn before deleting a column';
export const CASES_AUTO_APPROVED_SESSION_NAME = 'Remember the last opened project';

/** The first session of disputed-review.ts, whose review waits for a decision. */
export const DISPUTED_REVIEW_SESSION_NAME = 'List the board shortcuts in the docs';

export interface DisputedSample {
  name: string;
  request: string;
  /** Who upheld the disputed finding. */
  by: 'review' | 'qa';
}

/** Sessions of disputed-review.ts. A dispute is decided once, so each way on has its own. */
export const DISPUTED_SAMPLES: readonly DisputedSample[] = [
  {
    name: DISPUTED_REVIEW_SESSION_NAME,
    request: 'List the board shortcuts we have in the docs.',
    by: 'review',
  },
  {
    name: 'Document the board shortcuts for new members',
    request: 'New members should find the board shortcuts in the docs.',
    by: 'review',
  },
  {
    name: 'Add a shortcuts page to the docs',
    request: 'Add a page with the board shortcuts to the docs.',
    by: 'review',
  },
  {
    name: 'Write down the keyboard shortcuts of the board',
    request: 'Write down which keyboard shortcuts the board has.',
    by: 'review',
  },
  {
    name: 'Explain the board shortcuts in the docs',
    request: 'Explain the board shortcuts in the docs.',
    by: 'qa',
  },
];

/** Sessions of qa-review-findings.ts, with a QA fix request and the resulting follow-up. */
export const QA_REVIEW_SAMPLES = [
  { key: 'open', name: 'QA fix leaves the late finding open' },
  { key: 'fixed', name: 'QA fix also fixes the late finding' },
  { key: 'deferred', name: 'QA fix leaves another card its work' },
  { key: 'data', name: 'Missing QA data leaves product findings alone' },
  { key: 'repeat', name: 'Second QA fix omits the fixed finding' },
  { key: 'none', name: 'QA fix without review findings' },
] as const;

export type FirstJobsSample =
  | 'failed'
  | 'failedWithFindings'
  | 'passed'
  | 'besideReview'
  | 'outlastsReview'
  | 'withoutSetting'
  | 'noRunner';

/** Sessions of first-jobs.ts: what comes of a job that runs next to the review. */
export const FIRST_JOBS_SAMPLES: readonly { key: FirstJobsSample; name: string }[] = [
  { key: 'failed', name: 'First job failed, review approved' },
  { key: 'failedWithFindings', name: 'First job failed, review has findings' },
  { key: 'passed', name: 'First job passed and was kept' },
  { key: 'besideReview', name: 'First job runs next to the review' },
  { key: 'outlastsReview', name: 'First job runs longer than the review' },
  { key: 'withoutSetting', name: 'No first jobs, one check failed' },
  { key: 'noRunner', name: 'First job got no runner' },
];

/** The session whose Finalize run the Hub's refusal of the reviewer key ended. */
export const DISK_FULL_SESSION_NAME = 'Shorten the export file names';
export const DISK_WAIT_SESSION_NAME = 'Export the board while the disk is full';
export const REFUSED_REVIEW_SESSION_NAME = 'Leave archived cards out of the export';

export interface FixtureCard {
  key: string;
  column: 'To Do' | 'In Progress' | 'Review' | 'Done';
  title: string;
  description: string;
  priority: 'low' | 'medium' | 'high' | 'urgent';
  labels?: string[];
  /** Agent key. */
  assignee?: string;
  epic?: string;
  session?: string;
  blockedBy?: string[];
  comments?: Array<{ author: string; content: string; minutesAgo: number }>;
  minutesAgo: number;
}

export interface FixtureEpic {
  key: string;
  name: string;
  description: string;
  color: string;
  state: 'not_started' | 'in_progress' | 'done';
}

export interface FixtureWikiPage {
  key: string;
  slug: string;
  title: string;
  category: string;
  content: string;
  minutesAgo: number;
}

export interface PreviewFixture {
  project: {
    id: string;
    name: string;
    color: string;
    icon: string;
    commands: { install: string };
  };
  agents: FixtureAgent[];
  epics: FixtureEpic[];
  cards: FixtureCard[];
  wiki: FixtureWikiPage[];
  sessions: FixtureSession[];
}

export const PREVIEW_FIXTURE: PreviewFixture = {
  project: {
    id: 'agent-hub',
    name: 'Agent Hub',
    color: '#6366F1',
    icon: '🛰️',
    // The stand-in agent runs nothing, so opening a session must not start a
    // full `npm run install:all` in its worktree.
    commands: { install: 'true' },
  },
  agents: [
    {
      key: 'dev',
      name: 'Agent Hub Dev',
      role: 'dev',
      color: '#22C55E',
      systemPrompt: 'You are the full-stack engineer for Agent Hub.',
    },
    {
      key: 'docs',
      name: 'Agent Hub Docs',
      role: 'docs',
      color: '#0EA5E9',
      systemPrompt: 'You keep the Agent Hub wiki accurate after changes land.',
    },
  ],
  epics: [
    {
      key: 'preview',
      name: 'Preview verification',
      description: 'Agents verify their own changes in the running preview before committing.',
      color: '#6366F1',
      state: 'in_progress',
    },
    // Set running, with its manager session, by forward-cards.ts.
    {
      key: 'forward-cards',
      name: 'Forward card checks',
      description: 'Session forward cards an epic manager posts are checked before anyone presses.',
      color: '#F59E0B',
      state: 'in_progress',
    },
  ],
  cards: [
    {
      key: 'fixture',
      column: 'In Progress',
      title: 'Seed the preview with an Agent Hub fixture',
      description:
        '**Problem:** The preview boots an empty Hub.\n\n**Acceptance Criteria**\n- [x] Project, agents, board, wiki and sessions load on first boot\n- [ ] Chat streams a reply without an AI account',
      priority: 'high',
      labels: ['preview', 'dx'],
      assignee: 'dev',
      epic: 'preview',
      session: 'board-fix',
      comments: [
        {
          author: 'dev',
          content: 'Loading it through the transfer import so schema changes are absorbed.',
          minutesAgo: 40,
        },
      ],
      minutesAgo: 90,
    },
    {
      key: 'verify-status',
      column: 'To Do',
      title: 'Show verify status per feature in the session strip',
      description: 'List each touched feature with its last preview verdict.',
      priority: 'medium',
      labels: ['preview'],
      epic: 'preview',
      blockedBy: ['fixture'],
      minutesAgo: 80,
    },
    {
      key: 'wiki-search',
      column: 'To Do',
      title: 'Wiki search ignores the category filter',
      description: 'Filtering by `conventions` still returns architecture pages.',
      priority: 'low',
      labels: ['wiki', 'bug'],
      minutesAgo: 300,
    },
    {
      key: 'forward-reason',
      column: 'To Do',
      title: 'Show why a forward card was refused',
      description: 'A refused card reads "Can\'t be started:" with the reason.',
      priority: 'medium',
      labels: ['sessions'],
      epic: 'forward-cards',
      minutesAgo: 200,
    },
    {
      key: 'drag-order',
      column: 'Review',
      title: 'Keep card order after a drag between columns',
      description: 'Cards dropped mid-column jump to the bottom after a refresh.',
      priority: 'medium',
      labels: ['board', 'bug'],
      assignee: 'dev',
      session: 'board-fix',
      minutesAgo: 600,
    },
    {
      key: 'docs-finalize',
      column: 'Done',
      title: 'Document the Finalize automation levels',
      description: 'Manual, Review, Push and Merge, and which sessions default to which.',
      priority: 'medium',
      labels: ['docs'],
      assignee: 'docs',
      minutesAgo: 2000,
    },
    // Last, so the others keep their numbers.
    {
      key: 'old-qa-finding',
      column: 'To Do',
      title: OLD_QA_FINDING_TITLE,
      description: `Expected: the whole title can be read.\n\nActual: the title is cut off.\n\nFiled by the QA plan "Check the board on a phone": [open the plan](/projects/agent-hub/qa?plan=${OLD_QA_PLAN_ID})`,
      priority: 'medium',
      labels: ['qa-finding'],
      minutesAgo: 60 * 24 * 40,
    },
    {
      key: 'card-colors',
      column: 'In Progress',
      title: CLEAN_MERGE_PUSH_SESSION_NAME,
      description: 'Say in the docs what the color of a card stands for.',
      priority: 'low',
      labels: ['docs'],
      assignee: 'dev',
      session: 'clean-merge-push',
      minutesAgo: 480,
    },
    // Their acceptance cases are decided by acceptance-cases.ts.
    {
      key: 'column-count',
      column: 'To Do',
      title: 'Show the number of cards in a column header',
      description: 'The header of each board column shows how many cards the column has.',
      priority: 'low',
      labels: ['board'],
      minutesAgo: 400,
    },
    {
      key: 'readme-typos',
      column: 'To Do',
      title: 'Fix typos in the README',
      description: 'Correct the spelling mistakes in the setup section. No behavior changes.',
      priority: 'low',
      labels: ['docs'],
      minutesAgo: 420,
    },
    {
      key: 'moved-by',
      column: 'To Do',
      title: 'Show who moved a card',
      description: 'The card detail names the person who last moved the card.',
      priority: 'low',
      labels: ['board'],
      minutesAgo: 430,
    },
    {
      key: 'column-delete',
      column: 'In Progress',
      title: 'Ask before deleting a column',
      description: 'Deleting a board column that has cards asks for confirmation first.',
      priority: 'medium',
      labels: ['board'],
      assignee: 'dev',
      session: 'cases-to-approve',
      minutesAgo: 110,
    },
    {
      key: 'pin-card',
      column: 'To Do',
      title: 'Pin a card to the top of its column',
      description:
        'Cards can be pinned from their menu.\n\n**Acceptance Criteria**\n- [ ] A pinned card stays at the top of its column after a refresh\n- [ ] Unpinning puts it back in the normal order',
      priority: 'medium',
      labels: ['board'],
      minutesAgo: 440,
    },
    {
      key: 'rename-cache',
      column: 'To Do',
      title: 'Rename the internal session cache',
      description: 'Rename `SessCache` to `SessionCache` in the server. No behavior changes.',
      priority: 'low',
      labels: ['refactor'],
      minutesAgo: 460,
    },
  ],
  wiki: [
    {
      key: 'architecture',
      slug: 'architecture-overview',
      title: 'Architecture overview',
      category: 'architecture',
      minutesAgo: 3000,
      content: [
        '# Architecture overview',
        '',
        'Agent Hub runs agent CLIs (Claude Code, Cursor, Codex, Gemini) and streams their output to web, mobile and desktop clients over a WebSocket.',
        '',
        '- **server/**: Express and SQLite (WAL). Projects and agents live in `projects.json`; sessions, messages, board and wiki in the database.',
        '- **client/**: React, Vite and Tailwind.',
        '- **mobile/**: React Native and Expo, at parity with the web client.',
        '- **electron/**: the desktop shell around a bundled local server.',
      ].join('\n'),
    },
    {
      key: 'tests',
      slug: 'testing-conventions',
      title: 'Testing conventions',
      category: 'conventions',
      minutesAgo: 2500,
      content: [
        '# Testing conventions',
        '',
        'Every change ships with a Vitest test. Tests never spawn a real agent CLI and never reach a live deployment; mock the wrapper module or `fetch` instead.',
      ].join('\n'),
    },
    {
      key: 'preview',
      slug: 'session-preview',
      title: 'Session preview',
      category: 'architecture',
      minutesAgo: 120,
      content: [
        '# Session preview',
        '',
        'The preview boots the session worktree with its own data dir and loads this project from `server/preview-fixture/`. Chat replies come from a stand-in CLI, so no AI account is needed.',
        '',
        'Delete `.agent-hub-preview/data` and restart the preview to load the fixture again.',
      ].join('\n'),
    },
  ],
  sessions: [
    ...BROWSER_DIALOG_SESSIONS.map((name, i) => ({
      key: `native-dialog-${i}`,
      agent: 'dev',
      name,
      messages: [
        {
          role: 'assistant' as const,
          content: 'Send a dialog sample command to drive the sample page.',
          minutesAgo: 1,
        },
      ],
    })),
    {
      key: 'board-fix',
      agent: 'dev',
      name: 'Keep card order after a drag',
      messages: [
        {
          role: 'user',
          content:
            'Cards I drop in the middle of a column end up at the bottom after a refresh. Can you fix it?',
          minutesAgo: 95,
        },
        {
          role: 'assistant',
          minutesAgo: 93,
          tools: [
            {
              tool: 'Grep',
              input: { pattern: 'position', path: 'server/routes/board.ts' },
              output: 'server/routes/board.ts:1380: router.put(...cards/:cardId...)',
            },
            {
              tool: 'Read',
              input: { file_path: 'server/routes/board.ts' },
              output: '(1 200 lines)',
            },
          ],
          content: [
            'The move handler writes the new `column_id` but keeps the old `position`, so the card sorts by its position from the previous column.',
            '',
            '```ts',
            'const position = req.body.position ?? nextPosition(columnId);',
            'stmts.moveCard.run(columnId, position, cardId);',
            '```',
            '',
            'I added a regression test that drops a card between two others and reads the board back.',
          ].join('\n'),
        },
        {
          role: 'user',
          content: 'Looks good. Does mobile need the same change?',
          minutesAgo: 60,
        },
        {
          role: 'assistant',
          minutesAgo: 59,
          content:
            'No. Mobile sends the same `position` field through the same route, so the server fix covers both.',
        },
      ],
    },
    // Made the manager of its epic by forward-cards.ts, by session name.
    {
      key: 'forward-manager',
      agent: 'dev',
      name: 'Epic manager: Forward card checks',
      messages: [
        { role: 'user', content: 'Manage the epic "Forward card checks".', minutesAgo: 190 },
        {
          role: 'assistant',
          content: 'One ticket is ready. Tell me when to forward it.',
          minutesAgo: 189,
        },
      ],
    },
    // Their Finalize history is written by landing-runs.ts, by session name.
    {
      key: 'landing-waiting',
      agent: 'dev',
      name: 'Show board filters in the URL',
      messages: [
        {
          role: 'user',
          content: 'Put the board filters in the URL so a filtered board can be shared.',
          minutesAgo: 240,
        },
        {
          role: 'assistant',
          content: 'Done. The filters are read from and written to the query string.',
          minutesAgo: 230,
        },
      ],
    },
    {
      key: 'landing-ahead',
      agent: 'dev',
      name: 'Paginate the board activity log',
      messages: [
        { role: 'user', content: 'The activity log loads every entry. Page it.', minutesAgo: 270 },
        {
          role: 'assistant',
          content: 'Done. It loads 50 entries and fetches more on scroll.',
          minutesAgo: 260,
        },
      ],
    },
    {
      key: 'landing-line-1',
      agent: 'dev',
      name: 'Raise the card limit per column',
      messages: [
        { role: 'user', content: 'Allow 200 cards per column.', minutesAgo: 225 },
        { role: 'assistant', content: 'Done, in `config/limits.yaml`.', minutesAgo: 215 },
      ],
    },
    {
      key: 'landing-line-2',
      agent: 'dev',
      name: 'Fit one more card per column',
      messages: [
        { role: 'user', content: 'Allow 201 cards per column.', minutesAgo: 215 },
        { role: 'assistant', content: 'Done, in `config/limits.yaml`.', minutesAgo: 205 },
      ],
    },
    {
      key: 'landing-line-3',
      agent: 'dev',
      name: 'Fit two more cards per column',
      messages: [
        { role: 'user', content: 'Allow 202 cards per column.', minutesAgo: 205 },
        { role: 'assistant', content: 'Done, in `config/limits.yaml`.', minutesAgo: 195 },
      ],
    },
    {
      key: 'title-limits-chat',
      agent: 'dev',
      name: 'Coordinate the title limits',
      messages: [
        {
          role: 'user',
          content: 'Split the title limits into two sessions: one for cards, one for epics.',
          minutesAgo: 190,
        },
        { role: 'assistant', content: 'Started both sessions.', minutesAgo: 188 },
      ],
    },
    {
      key: 'title-limits-cards',
      agent: 'dev',
      name: 'Limit card titles to 60 characters',
      messages: [
        { role: 'user', content: 'Limit card titles to 60 characters.', minutesAgo: 187 },
        { role: 'assistant', content: 'Done, in `config/limits.yaml`.', minutesAgo: 180 },
      ],
    },
    {
      key: 'title-limits-epics',
      agent: 'dev',
      name: 'Limit epic names to 60 characters',
      messages: [
        { role: 'user', content: 'Limit epic names to 60 characters.', minutesAgo: 186 },
        { role: 'assistant', content: 'Done, in `config/limits.yaml`.', minutesAgo: 178 },
      ],
    },
    {
      key: 'rebase-registry',
      agent: 'dev',
      name: 'Add a feature map entry for card templates',
      messages: [
        { role: 'user', content: 'Add card templates to the feature map.', minutesAgo: 300 },
        {
          role: 'assistant',
          content: 'Added the entry to `.agent-hub/features.yaml`.',
          minutesAgo: 290,
        },
      ],
    },
    {
      key: 'rebase-same-file',
      agent: 'dev',
      name: 'Log slow requests at startup',
      messages: [
        {
          role: 'user',
          content: 'Log requests that take over a second while the Hub starts.',
          minutesAgo: 330,
        },
        { role: 'assistant', content: 'Done, in `server/index.ts`.', minutesAgo: 320 },
      ],
    },
    {
      key: 'rebase-all-jobs',
      agent: 'dev',
      name: 'Share the date formatter with mobile',
      messages: [
        {
          role: 'user',
          content: 'Mobile and web format dates differently. Share one formatter.',
          minutesAgo: 360,
        },
        {
          role: 'assistant',
          content: 'Moved it to `shared/utils/dates.ts`; both use it now.',
          minutesAgo: 350,
        },
      ],
    },
    {
      key: 'rebase-changed',
      agent: 'dev',
      name: 'Rename the wiki sidebar labels',
      messages: [
        {
          role: 'user',
          content: 'Rename "Pages" to "Articles" in the wiki sidebar.',
          minutesAgo: 390,
        },
        { role: 'assistant', content: 'Renamed on web and mobile.', minutesAgo: 380 },
      ],
    },
    {
      key: 'rebase-test-data',
      agent: 'dev',
      name: 'Group reminders by day',
      messages: [
        { role: 'user', content: 'Group the reminders in the inbox by day.', minutesAgo: 375 },
        {
          role: 'assistant',
          content: 'Done. I also added reminders of three days to the test data, as QA asked.',
          minutesAgo: 365,
        },
      ],
    },
    // Its Finalize run is started by landing-runs.ts on every boot.
    {
      key: 'test-data-request',
      agent: 'dev',
      name: 'Show who archived a card',
      messages: [
        { role: 'user', content: 'Archived cards should say who archived them.', minutesAgo: 30 },
        {
          role: 'assistant',
          content: 'Done. The card shows the name and the date below its title.',
          minutesAgo: 20,
        },
      ],
    },
    // Its run, which waits for space on a full disk, is made by disk-full.ts on every boot.
    {
      key: 'disk-wait',
      agent: 'dev',
      name: DISK_WAIT_SESSION_NAME,
      messages: [
        { role: 'user', content: 'Add a button that exports the board as CSV.', minutesAgo: 15 },
        { role: 'assistant', content: 'Added to the board menu.', minutesAgo: 8 },
      ],
    },
    // Its run, which waited for space on a full disk, is made by disk-full.ts.
    {
      key: 'disk-full',
      agent: 'dev',
      name: DISK_FULL_SESSION_NAME,
      messages: [
        {
          role: 'user',
          content: 'Leave the project id out of export file names.',
          minutesAgo: 410,
        },
        { role: 'assistant', content: 'Export files are named by date now.', minutesAgo: 400 },
      ],
    },
    ...QA_REVIEW_SAMPLES.map(({ key, name }) => ({
      key: `qa-review-${key}`,
      agent: 'dev',
      name,
      messages: [
        {
          role: 'user' as const,
          content: 'Keep archived cards out of the board totals.',
          minutesAgo: 30,
        },
      ],
    })),
    // Their runs are made by first-jobs.ts on every boot.
    ...FIRST_JOBS_SAMPLES.map(({ key, name }, i) => ({
      key: `first-jobs-${key}`,
      agent: 'dev',
      name,
      messages: [
        {
          role: 'user' as const,
          content: 'Leave archived cards out of the board export.',
          minutesAgo: 500 + 2 * i,
        },
        { role: 'assistant' as const, content: 'Done and committed.', minutesAgo: 499 + 2 * i },
      ],
    })),
    // Its worktree and commit are made by rebase-conflict.ts, by session name.
    {
      key: 'rebase-conflict',
      agent: 'dev',
      name: REBASE_CONFLICT_SESSION_NAME,
      messages: [
        {
          role: 'user',
          content: 'The release checklist should start with the newest incidents.',
          minutesAgo: 420,
        },
        {
          role: 'assistant',
          content: `Done and committed. The first step of \`docs/release-checklist.md\` now says "${CHECKLIST_FIRST_IN_SESSION}" Main has since rewritten the same step, so Finalize will hit a conflict there.`,
          minutesAgo: 410,
        },
      ],
    },
    // Their commits and disputed Finalize runs are written by disputed-review.ts, by session name.
    ...DISPUTED_SAMPLES.map(
      (sample, i): FixtureSession => ({
        key: `disputed-${i + 1}`,
        agent: 'dev',
        name: sample.name,
        messages: [
          { role: 'user', content: sample.request, minutesAgo: 35 + i },
          {
            role: 'assistant',
            content: 'Done and committed. `docs/board-shortcuts.md` lists both of them.',
            minutesAgo: 30 + i,
          },
        ],
      }),
    ),
    // Its ended Finalize run is written by refused-review.ts, by session name.
    {
      key: 'refused-review',
      agent: 'dev',
      name: REFUSED_REVIEW_SESSION_NAME,
      messages: [
        {
          role: 'user',
          content: 'Archived cards should be left out of the CSV export.',
          minutesAgo: 450,
        },
        {
          role: 'assistant',
          content: 'Done and committed. The export skips archived cards now.',
          minutesAgo: 440,
        },
      ],
    },
    // Their Finalize history is written by clean-merge.ts, by session name.
    {
      key: 'clean-merge-push',
      agent: 'dev',
      name: CLEAN_MERGE_PUSH_SESSION_NAME,
      messages: [
        { role: 'user', content: 'Say in the docs what the card colors mean.', minutesAgo: 480 },
        {
          role: 'assistant',
          content: 'Done and committed, in `docs/guides/card-colors.md`.',
          minutesAgo: 470,
        },
      ],
    },
    {
      key: 'clean-merge-clash',
      agent: 'dev',
      name: CLEAN_MERGE_CLASH_SESSION_NAME,
      messages: [
        {
          role: 'user',
          content: 'Add a check that every background job has a schedule.',
          minutesAgo: 500,
        },
        {
          role: 'assistant',
          content: 'Done. The check reads `config/jobs.yaml` and `config/schedules.yaml`.',
          minutesAgo: 490,
        },
      ],
    },
    {
      key: 'clean-merge-refused',
      agent: 'dev',
      name: CLEAN_MERGE_REFUSED_SESSION_NAME,
      messages: [
        { role: 'user', content: 'Show the epics I touched last first.', minutesAgo: 520 },
        { role: 'assistant', content: 'Done and committed.', minutesAgo: 510 },
      ],
    },
    // Their acceptance cases are written by acceptance-cases.ts, by session name.
    {
      key: 'cases-to-approve',
      agent: 'dev',
      name: CASES_TO_APPROVE_SESSION_NAME,
      messages: [
        {
          role: 'user',
          content: 'Ask for confirmation before a column with cards is deleted.',
          minutesAgo: 105,
        },
        {
          role: 'assistant',
          content: 'I wrote the acceptance cases. Approve them and I will build it.',
          minutesAgo: 104,
        },
      ],
    },
    {
      key: 'cases-auto-approved',
      agent: 'dev',
      name: CASES_AUTO_APPROVED_SESSION_NAME,
      messages: [
        {
          role: 'user',
          content: 'Open the project I used last when I come back.',
          minutesAgo: 115,
        },
        {
          role: 'assistant',
          content: 'The acceptance cases are approved. I am building it now.',
          minutesAgo: 114,
        },
      ],
    },
    {
      key: 'docs',
      agent: 'docs',
      name: 'Document Finalize automation levels',
      messages: [
        {
          role: 'user',
          content: 'Write a wiki page on the Finalize automation levels.',
          minutesAgo: 2100,
        },
        {
          role: 'assistant',
          minutesAgo: 2090,
          content: [
            'Done. The page covers the four levels:',
            '',
            '| Level | After review |',
            '| --- | --- |',
            '| Manual | Nothing; you press Finalize |',
            '| Review | Runs the in-Hub review |',
            '| Push | Pushes the branch and opens the PR |',
            '| Merge | Merges once checks pass |',
          ].join('\n'),
        },
      ],
    },
  ],
};

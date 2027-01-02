/**
 * What the collision rule (finalize/base-drift.ts) decides, ready to be tried:
 * passed pull requests that main moved past, and a landing line with real
 * waits.
 *
 * Both work on git repos of their own: the pull requests on the repo
 * repository.ts hosted, the line on a scratch repo, so a session preview's
 * checkout is never touched.
 */
import { execFile } from 'node:child_process';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { getDb, getStmts } from '../db.js';
import { DEFAULT_BASE_DRIFT_HAZARD_PATHS } from '../finalize/base-drift-policy.js';
import { branchChangedPaths } from '../finalize/base-drift.js';
import { landingsCollide } from '../finalize/landing-collision.js';
import { releaseLandingTurn, takeLandingTurn } from '../finalize/landing-turn.js';
import { reportLandingTurnWait } from '../finalize/machine-wait.js';
import { writeFinalizeLandingWaitTimeline } from '../finalize/timeline-message.js';
import { writeFinalizeRunPrUrl } from '../finalize/provenance.js';
import {
  createFinalizeRunSignal,
  registerFinalizeRunAbort,
} from '../finalize/run-abort-registry.js';
import { gitHostRepoPath } from '../git-host/repo-store.js';
import type { BroadcastFn, FinalizeRunRow } from '../types.js';
import type { HubRequest } from './seed.js';

export function git(cwd: string, args: string[], input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile('git', args, { cwd, timeout: 60_000 }, (err, stdout) =>
      err ? reject(err) : resolve(stdout.trim()),
    );
    child.stdin?.on('error', () => {});
    child.stdin?.end(input ?? '');
  });
}

/** One commit on `ref`, on top of `from`, writing `files`. */
export async function commit(
  repo: string,
  ref: string,
  from: string | null,
  message: string,
  files: Record<string, string>,
  /** `Name <email>`; left out, the committer wrote it. */
  author?: string,
): Promise<string> {
  const data = (text: string) => `data ${Buffer.byteLength(text)}\n${text}`;
  const stamp = `${Math.floor(Date.now() / 1000)} +0000`;
  await git(
    repo,
    ['fast-import', '--quiet'],
    [
      `commit ${ref}`,
      ...(author ? [`author ${author} ${stamp}`] : []),
      `committer Agent Hub Dev <dev@agent-hub.invalid> ${stamp}`,
      data(message),
      ...(from ? [`from ${from}`] : []),
      ...Object.entries(files).flatMap(([file, text]) => [`M 100644 inline ${file}`, data(text)]),
      '',
    ].join('\n'),
  );
  return git(repo, ['rev-parse', ref]);
}

export const CHECKLIST = 'docs/release-checklist.md';
/** Long enough that its first and last step are separate changes to git. */
function checklist(first: string, last: string): string {
  const steps = Array.from({ length: 40 }, (_, i) => `Check area ${i + 2} of the app.`);
  return `# Release checklist\n\n${[first, ...steps, last].map((s) => `- ${s}\n`).join('')}`;
}
export const CHECKLIST_FIRST = 'Read the open incidents.';
export const CHECKLIST_FIRST_ON_MAIN = 'Read the open incidents and the error budget.';
const LAST = 'Post the release notes.';

const SHARED_FILES = {
  '.agent-hub/ci.yaml':
    'version: 2\non: [finalize]\njobs:\n  checks:\n    runs-on: ubuntu-24.04\n' +
    '    steps:\n      - name: Test\n        run: npm test\n',
  [CHECKLIST]: checklist(CHECKLIST_FIRST, LAST),
  'docs/guides/boards.md': '# Boards\n\nA board has four columns.\n',
  'db/migrations/0001_init.sql': 'CREATE TABLE cards (id TEXT PRIMARY KEY);\n',
};

/** Passed pull requests, each with its own files. */
const PULLS: Array<{
  headBranch: string;
  title: string;
  body: string;
  files: Record<string, string>;
}> = [
  {
    headBranch: 'docs/card-templates-guide',
    title: 'Add a guide to card templates',
    body: 'Main has since gained another file in the same folder, `docs/guides/`.',
    files: { 'docs/guides/card-templates.md': '# Card templates\n\nPick one in New card.\n' },
  },
  {
    headBranch: 'docs/release-rollback',
    title: 'Add the rollback step to the release checklist',
    body: `Changes the end of \`${CHECKLIST}\`. Main has since changed its beginning.`,
    files: { [CHECKLIST]: checklist(CHECKLIST_FIRST, 'Write down how to roll back.') },
  },
  {
    headBranch: 'feat/card-due-date',
    title: 'Add a due date column to cards',
    body: 'Adds a migration. Main has since gained another one in the same folder.',
    files: { 'db/migrations/0002_a.sql': 'ALTER TABLE cards ADD COLUMN due_date TEXT;\n' },
  },
];

/** What main gains after the pull requests branched off. */
const MAIN_MOVES = {
  'docs/guides/epics.md': '# Epics\n\nAn epic groups cards.\n',
  [CHECKLIST]: checklist(CHECKLIST_FIRST_ON_MAIN, LAST),
  'db/migrations/0002_b.sql': 'ALTER TABLE cards ADD COLUMN estimate INTEGER;\n',
};

/** Set once the commits below exist, so a restart does not bring merged pull requests back. */
const SEEDED_REF = 'refs/agent-hub/preview-fixture/collisions';

/** The commit main was at before MAIN_MOVES; null when this fixture did not host the repo. */
export async function fixtureMainBeforeItMoved(opts: {
  request: HubRequest;
  projectId: string;
}): Promise<string | null> {
  const host = await opts.request(
    'GET',
    `/api/projects/${encodeURIComponent(opts.projectId)}/git-host`,
  );
  if (!(host.body as { enabled?: boolean }).enabled) return null;
  const repo = gitHostRepoPath(opts.projectId);
  return (await git(repo, ['for-each-ref', '--format=%(objectname)', SEEDED_REF])) || null;
}

/** Opens a pull request whose head a Finalize run has passed, and returns its number. */
export async function openPassedPull(opts: {
  request: HubRequest;
  projectId: string;
  headBranch: string;
  headSha: string;
  title: string;
  body: string;
  runId: string;
  endedAt: number;
}): Promise<number> {
  const { request, projectId, headBranch, headSha, title, body, runId, endedAt } = opts;
  const stmts = getStmts();
  const startedAt = endedAt - 120_000;
  // Before the pull request opens: a validated head needs no CI of its own.
  stmts.insertFinalizeRun.run(
    ...[runId, '', null, projectId, headBranch, headSha, runId, 'running', 'tasks'],
    ...['agent_block', null, 'preview-fixture', 'Agent Hub Dev', 'dev@agent-hub.invalid'],
    ...[null, startedAt, 'full'],
  );
  stmts.updateFinalizeRunReviewerVerdict.run('approved', runId);
  stmts.upsertFinalizeRunJob.run(runId, 'checks', '', 'passed', 0, startedAt, endedAt, null);
  stmts.upsertFinalizeRunStep.run(
    ...[runId, 1, 'checks / Test', 'passed', 0, startedAt, endedAt, 'checks', ''],
  );
  stmts.markFinalizeRunReadyToPush.run(headSha, runId);
  const pull = await request('POST', `/api/projects/${encodeURIComponent(projectId)}/pulls`, {
    json: { headBranch, baseBranch: 'main', title, body },
  });
  if (pull.status !== 201) {
    throw new Error(`Preview fixture: opening "${title}": ${JSON.stringify(pull.body)}`);
  }
  const { prUrl, number } = pull.body as { prUrl: string; number: number };
  writeFinalizeRunPrUrl({ stmts }, { runId, prUrl });
  stmts.markFinalizeRunPushed.run(runId);
  return number;
}

/** Open pull requests whose checks passed before main moved. Needs the hosted repo. */
export async function seedFixtureMovedPastPulls(opts: {
  request: HubRequest;
  projectId: string;
}): Promise<boolean> {
  const { request, projectId } = opts;
  const base = `/api/projects/${encodeURIComponent(projectId)}`;
  const host = await request('GET', `${base}/git-host`);
  if (!(host.body as { enabled?: boolean }).enabled) return false;
  const repo = gitHostRepoPath(projectId);
  if (await git(repo, ['for-each-ref', SEEDED_REF])) return false;

  const main = 'refs/heads/main';
  const shared = await commit(repo, main, `${main}^0`, 'Add CI and the docs', SHARED_FILES);
  const heads: string[] = [];
  for (const { headBranch, title, files } of PULLS) {
    heads.push(await commit(repo, `refs/heads/${headBranch}`, shared, title, files));
  }
  await commit(repo, main, shared, 'Extend the docs and estimate cards', MAIN_MOVES);

  for (const [i, { headBranch, title, body }] of PULLS.entries()) {
    await openPassedPull({
      ...{ request, projectId, headBranch, title, body },
      runId: `preview-fixture-${projectId}-passed-${i + 1}`,
      headSha: heads[i]!,
      endedAt: Date.now() - (30 - i) * 60_000,
    });
  }
  await git(repo, ['update-ref', SEEDED_REF, shared]);
  return true;
}

/**
 * Puts the runs in a real landing line, in order. Each changes the same line of
 * one file, so the first holds its turn and the others wait for all before
 * them. Stop Finalize takes a run out of the line, as it does for any run.
 */
export async function seedFixtureLandingLine(opts: {
  /** Names the line; runs wait only for runs in the same one. */
  line: string;
  runIds: string[];
  broadcast: BroadcastFn;
}): Promise<void> {
  const deps = { stmts: getStmts(), broadcast: opts.broadcast };
  const repo = await mkdtemp(path.join(os.tmpdir(), 'preview-fixture-line-'));
  await git(repo, ['init', '-q', '--bare', '-b', 'main']);
  const file = 'config/limits.yaml';
  const limit = (n: number) => ({ [file]: `cardsPerColumn: ${n}\n` });
  const baseSha = await commit(repo, 'refs/heads/main', null, 'Add limits', limit(100));

  for (const [i, runId] of opts.runIds.entries()) {
    const headSha = await commit(
      repo,
      `refs/heads/limit-${i + 1}`,
      baseSha,
      'Change the limit',
      limit(200 + i),
    );
    const paths = (await branchChangedPaths({ worktreePath: repo, baseSha, headSha })) ?? [file];
    const { signal, abort } = createFinalizeRunSignal();
    registerFinalizeRunAbort(runId, abort);
    signal.onAbort(() => releaseLandingTurn(runId));
    const { session_id: sessionId } = deps.stmts.getFinalizeRun.get(runId) as FinalizeRunRow;
    // The line forms again on every boot; keep the one entry of this boot.
    getDb()
      .prepare(
        `DELETE FROM messages WHERE session_id = ? AND metadata LIKE '%"finalize_landing_wait"%'`,
      )
      .run(sessionId);
    let announced = false;
    await new Promise<void>((settled, failed) => {
      takeLandingTurn({
        // Apart from the project's own line, so it never holds up a real run.
        scope: `preview-fixture/${opts.line}`,
        runId,
        change: { worktreePath: repo, baseSha, headSha, paths },
        collides: (ahead, behind) =>
          landingsCollide(ahead, behind, {
            hazardPaths: [...DEFAULT_BASE_DRIFT_HAZARD_PATHS],
            additivePaths: [],
          }),
        signal,
        onWait: (runsAhead, aheadRunIds) => {
          reportLandingTurnWait(deps, runId, runsAhead);
          if (!announced) {
            announced = true;
            writeFinalizeLandingWaitTimeline(deps, { sessionId, runId, round: 1, aheadRunIds });
          }
          settled();
        },
      }).then((turn) => {
        if (turn.kind === 'granted') reportLandingTurnWait(deps, runId, 0);
        settled();
      }, failed);
    });
  }
}

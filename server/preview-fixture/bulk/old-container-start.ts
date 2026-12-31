/**
 * What a job container that could not start left behind before its error lost the
 * variables of the `docker run` command: the values in the chat, in a stored step log,
 * in a card comment and in a wiki page with an earlier version. The Hub masks them in
 * the background at its first start (`stored-secret-cleanup.ts`), once, so they have to
 * be there before that. All values are made up.
 */
import { randomUUID } from 'crypto';
import { mkdirSync, writeFileSync } from 'fs';
import path from 'path';
import type Database from 'better-sqlite3';
import { buildFinalizeStepLogKey, encodeStepLog } from '../../finalize/finalize-log-store.js';
import {
  writeFinalizeChecksRoundTimeline,
  writeFinalizeRunStartedTimeline,
  writeFinalizeRunTerminalTimeline,
  type TimelineMessageDeps,
} from '../../finalize/timeline-message.js';
import { BULK_PROJECTS, BULK_USERS, bulkAgentId } from './projects.js';
import { createRowWriter, SchemaMismatchError } from './row-writer.js';

/** Of the session, and of the card that is linked to it. */
export const OLD_START_SESSION = 'Container start failed';
export const OLD_START_WIKI_PAGE = 'Failed container start';
export const OLD_START_TOKENS = {
  GH_TOKEN: 'fake-old-gh-token-0001',
  EXPO_TOKEN: 'fake-old-expo-token-0002',
} as const;

const { GH_TOKEN, EXPO_TOKEN } = OLD_START_TOKENS;
const DOCKER_ERROR = 'docker: Error response from daemon: no space left on device';
const START_ERROR =
  'failed to start job container finalize-old: Command failed: docker run -d --privileged ' +
  `--cgroupns=host --name finalize-old -e GH_TOKEN=${GH_TOKEN} -e EXPO_TOKEN=${EXPO_TOKEN} ` +
  '-e NODE_ENV=test agent-hub/finalize-runner:ubuntu-24.04 ' +
  '/usr/local/bin/runner-entrypoint.sh daemon';

const NEEDED = {
  sessions: ['id', 'agent_id', 'name', 'owner_user_id', 'created_at', 'updated_at'],
  messages: ['id', 'session_id', 'role', 'content', 'metadata', 'created_at'],
  kanban_card_comments: ['id', 'card_id', 'author', 'content', 'created_at'],
  finalize_runs: ['id', 'session_id', 'project_id', 'status', 'started_at', 'ended_at'],
  finalize_run_steps: ['run_id', 'step_index', 'exit_code', 'log_storage_kind', 'log_key'],
  wiki_pages: ['id', 'project_id', 'title', 'slug', 'content', 'category'],
} as const;

const DAY = 86_400_000;
const sqlTime = (at: number) => new Date(at).toISOString().replace('T', ' ').slice(0, 19);

const wikiPage = (firstSentence: string) =>
  `# ${OLD_START_WIKI_PAGE}\n\n${firstSentence} The run used ${GH_TOKEN} to read the repository.\n\n` +
  'Free some disk space on the machine and start Finalize again.';

/** Call it on the database the other rows were just written to. */
export function writeOldContainerStart(
  db: Database.Database,
  opts: { dataDir: string; now: Date },
): void {
  const project = BULK_PROJECTS[0]!;
  const { write } = createRowWriter(db, NEEDED);
  const start = opts.now.getTime() - 3 * DAY;
  const sessionId = randomUUID();
  const runId = randomUUID();
  const attempt = randomUUID();
  const headSha = 'c'.repeat(40);
  const logKey = buildFinalizeStepLogKey(runId, 1, attempt);
  const owner = BULK_USERS.owner.id;

  db.transaction(() => {
    write('sessions', {
      id: sessionId,
      agent_id: bulkAgentId(project.id, 'dev'),
      name: OLD_START_SESSION,
      owner_user_id: owner,
      created_at: sqlTime(start),
      updated_at: sqlTime(start + 600_000),
    });

    let at = start;
    const say = (role: string, content: string, metadata: string | null = null) => {
      at += 60_000;
      write('messages', {
        ...{ id: randomUUID(), session_id: sessionId, role, content, metadata },
        created_at: sqlTime(at),
      });
    };
    say('system', `${START_ERROR}\n${DOCKER_ERROR}`);
    say('assistant', `The output shows the token ${GH_TOKEN}, so it has to be replaced.`);
    say('user', 'Thanks. I freed some disk space, please try again tomorrow.');

    // The board keeps its number of cards: one without a session gets this one.
    const card = db
      .prepare(
        `SELECT c.id FROM kanban_cards c
           JOIN kanban_boards b ON b.id = c.board_id
           JOIN kanban_columns k ON k.id = c.column_id
          WHERE b.project_id = ? AND k.name = 'To Do' AND c.session_id IS NULL
          ORDER BY c.position DESC LIMIT 1`,
      )
      .pluck()
      .get(project.id) as string | undefined;
    if (!card) throw new SchemaMismatchError('there is no card in To Do without a session');
    db.prepare('UPDATE kanban_cards SET title = ?, session_id = ? WHERE id = ?').run(
      ...[OLD_START_SESSION, sessionId, card],
    );
    write('kanban_card_comments', {
      id: randomUUID(),
      card_id: card,
      author: project.agents[0]!.name,
      content: `The error also shows ${EXPO_TOKEN}, the token for mobile builds.`,
      created_at: sqlTime(start + 300_000),
    });

    const startedAt = start + 360_000;
    const endedAt = startedAt + 120_000;
    write('finalize_runs', {
      ...{ id: runId, card_id: card, session_id: sessionId, project_id: project.id },
      ...{ branch: 'agent-hub/container-start-failed', head_sha: headSha, idempotency_key: runId },
      ...{ status: 'infra_error', phase: 'tasks', trigger_source: 'ui_button' },
      ...{ triggered_by_user_id: owner, reviewer_verdict: 'approved' },
      ...{ author_name: 'Agent Hub Preview', author_email: 'preview@example.com' },
      ...{ failure_reason: 'container_unavailable', mode: 'full', loop_round: 1 },
      ...{ started_at: startedAt, ended_at: endedAt },
    });
    const step = { name: 'test', state: 'failed', startedAt, endedAt };
    write('finalize_run_steps', {
      ...{ run_id: runId, step_index: 1, name: step.name, state: step.state, exit_code: -1 },
      ...{ started_at: startedAt, ended_at: endedAt, job_id: 'test', log_attempt: attempt },
      ...{ log_storage_kind: 'local', log_key: logKey, log_lines: 2, log_truncated: 0 },
    });
    const about = { sessionId, runId };
    const timeline = {
      broadcast: () => {},
      stmts: {
        addMessage: {
          run: (_id: string, _session: string, role: string, content: string, ...rest: string[]) =>
            say(role, content, rest[3]),
        },
        touchSession: { run: () => {} },
        getMessageById: { get: () => undefined },
      },
    } as unknown as TimelineMessageDeps;
    writeFinalizeRunStartedTimeline(timeline, { ...about, triggerSource: 'ui_button', headSha });
    writeFinalizeChecksRoundTimeline(timeline, {
      ...{ ...about, round: 1 },
      steps: [{ ...step, index: 1, exitCode: -1 }],
    });
    writeFinalizeRunTerminalTimeline(timeline, {
      ...{ ...about, status: 'infra_error', round: 1, failureReason: 'container_unavailable' },
    });

    const pageId = randomUUID();
    write('wiki_pages', {
      ...{ id: pageId, project_id: project.id, title: OLD_START_WIKI_PAGE },
      ...{ slug: 'failed-container-start', category: 'troubleshooting', updated_by: 'agent' },
      content: wikiPage('A job container did not start.'),
      ...{ created_at: sqlTime(start), updated_at: sqlTime(start) },
    });
    // The trigger keeps the text above as an earlier version.
    db.prepare('UPDATE wiki_pages SET content = ?, updated_at = ? WHERE id = ?').run(
      wikiPage('A job container did not start because the disk was full.'),
      ...[sqlTime(start + DAY), pageId],
    );
    db.prepare(
      `INSERT INTO wiki_pages_fts (rowid, title, content, slug, project_id)
       SELECT rowid, title, content, slug, project_id FROM wiki_pages WHERE id = ?`,
    ).run(pageId);
  })();

  const file = path.join(opts.dataDir, 'artifacts', logKey);
  mkdirSync(path.dirname(file), { recursive: true });
  const lines = [`[spawn-error] ${START_ERROR}`, DOCKER_ERROR];
  writeFileSync(
    file,
    encodeStepLog({
      lines: lines.map((text) => ({ stream: 'stderr', text })),
      truncated: false,
      totalLines: lines.length,
    }),
  );
}

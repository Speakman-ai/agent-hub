/**
 * Unattended setups whose change is in Finalize, one project each because the
 * outcome is kept:
 *
 *   asks        A dev server setup. The message "ask which key to use" in its session
 *               makes the stand-in agent end with a question (`fake-agent-cli.sh`).
 *   quiet       The same, to send anything else in: it stays in Finalize.
 *   credential  Its last reply is a credential card nobody filled in.
 *   switched    The same as `asks`, whose turn already ended with a question, while the Hub
 *               had another organization active. It is stopped, with its settings put back.
 *   disputed    A CI setup whose review upheld a finding the agent disputed.
 *
 * The Hub's own check ends `credential` and `disputed` within a minute. No orchestrator
 * drives the runs, so `asks` and `quiet` stay as they are until somebody acts.
 */
import { randomUUID } from 'node:crypto';
import { getDb, getStmts } from '../db.js';
import { ensureKanbanCardForSession } from '../finalize/ensure-kanban-card.js';
import { REVIEW_DISPUTED_REASON } from '../finalize/review-dispute.js';
import { currentOrg } from '../org-work.js';
import { findProject, saveProjects } from '../project-model.js';
import type { SessionRow } from '../types.js';
import { trackSetupWrites } from '../unattended-setup.js';
import { endUnattendedTurn } from '../unattended-turn.js';

export type SeedSetupInFinalize = 'asks' | 'quiet' | 'credential' | 'switched' | 'disputed';

const QUESTION = 'Which port should the preview use?';
const HEAD = 'c4d5'.repeat(10);
const CREDENTIAL_CARD = `The checks need a token.

\`\`\`agenthub:credential-request
${JSON.stringify({
  requestId: 'setup-registry-token',
  service: 'Package registry',
  purpose: 'Install the private packages in CI.',
  fields: [{ key: 'token', label: 'Token', type: 'password' }],
})}
\`\`\``;

/** Once per project: a restart keeps what became of the setup. */
export async function seedSetupInFinalize(opts: {
  createSession: (name: string) => Promise<{ id: string }>;
  projectId: string;
  agentId: string;
  kind: SeedSetupInFinalize;
  /** Runs `work` while another organization is active. */
  elsewhere: (work: () => Promise<void>) => Promise<void>;
}): Promise<void> {
  const { projectId, agentId, kind } = opts;
  const db = getDb();
  const stmts = getStmts();
  if (db.prepare('SELECT 1 FROM setup_records WHERE project_id = ?').get(projectId)) return;
  const project = findProject(projectId)!;
  const setup = kind === 'disputed' ? 'finalize' : 'dev_server';
  const title = setup === 'finalize' ? '[Finalize Setup]' : '[Dev Server Setup]';
  const { id: sessionId } = await opts.createSession(`${title} ${project.name}`);
  const session = stmts.getSession.get(sessionId) as SessionRow;
  stmts.updateSessionFinalizeAutomation.run('push', sessionId);

  const now = Date.now();
  const say = (role: 'user' | 'assistant', content: string, minutesAgo: number) =>
    db
      .prepare(
        `INSERT INTO messages (id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        randomUUID(),
        sessionId,
        role,
        content,
        new Date(now - minutesAgo * 60_000).toISOString().slice(0, 19).replace('T', ' '),
      );
  say('user', 'Set this project up. Nobody will answer.', 5);
  say('assistant', 'The setup is done and committed.', 4);
  if (kind === 'credential') say('assistant', CREDENTIAL_CARD, 1);
  if (kind === 'switched') say('assistant', QUESTION, 1);

  const { card } = ensureKanbanCardForSession(
    { stmts, broadcast: () => {}, findAgent: () => null },
    { projectId, session },
  );
  const runId = `preview-fixture-${projectId}`;
  const disputed = kind === 'disputed';
  stmts.insertFinalizeRun.run(
    runId,
    card.id,
    sessionId,
    projectId,
    session.worktree_branch ?? `fixture/${runId}`,
    HEAD,
    runId,
    disputed ? 'disputed' : 'dispatching',
    'review',
    'agent_block',
    null,
    session.owner_user_id ?? 'preview-fixture',
    'Dev',
    'dev@agent-hub.invalid',
    null,
    now - 3 * 60_000,
    'full',
  );
  if (disputed) {
    db.prepare('UPDATE finalize_runs SET failure_reason = ?, ended_at = ? WHERE id = ?').run(
      REVIEW_DISPUTED_REASON,
      now,
      runId,
    );
  }

  // Last, because from here on the Hub's check looks at the setup.
  db.transaction(() => {
    db.prepare(
      `INSERT INTO setup_records
         (project_id, kind, session_id, agent_id, status, commit_sha, finalize_status,
          finalize_run_id, started_at, accepted_at)
       VALUES (?, ?, ?, ?, 'finalizing', ?, 'running', ?, ?, ?)`,
    ).run(projectId, setup, sessionId, agentId, HEAD, runId, now - 5 * 60_000, now - 4 * 60_000);
    if (setup !== 'dev_server') return;
    trackSetupWrites(project, sessionId, () => {
      const devServer = {
        startCommand: 'npm run dev',
        portMap: [{ internalPort: 3000, label: 'web' }],
      };
      project.prEnv = { ...project.prEnv, devServer } as typeof project.prEnv;
      saveProjects();
    });
  })();

  if (kind === 'switched') {
    const org = currentOrg();
    const turn = { sessionId, text: QUESTION, asked: [QUESTION], willResume: false };
    await opts.elsewhere(() => endUnattendedTurn(turn, org));
  }
}

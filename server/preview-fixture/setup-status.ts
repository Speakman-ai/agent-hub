/**
 * What the Setup list of four self-running projects shows:
 *
 *   ready    Everything that can be set up is, with a green run of the default branch.
 *   fresh    As a project without a known stack is created: the placeholder CI config.
 *   stopped  An unattended Finalize setup stopped, and the saved dev server did not
 *            start at the last readiness check.
 *   deleted  An unattended Finalize setup completed, and a later commit on the
 *            default branch deleted its CI config.
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { currentDbHandle, getDb, getStmts } from '../db.js';
import {
  defaultBranchCommit,
  qaSetupFingerprint,
  readFinalizeQaSetup,
} from '../finalize/qa-setup.js';
import { createLogSource } from '../logs/log-sources-store.js';
import { insertLogRecords } from '../logs/logs-db.js';
import { findProject, saveProjects } from '../project-model.js';
import { buildStarterCiYaml } from '../provisioning/hosted-git-bootstrap.js';
import { listRumClients, mintRumClient } from '../rum-clients-store.js';
import type { QaReadinessCheckResult, QaReadinessLevel } from '../../shared/utils/qaReadiness.js';

export type SeedSetup = 'ready' | 'fresh' | 'stopped' | 'deleted';

const DEV_SERVER = {
  startCommand: 'npm run dev',
  portMap: [{ internalPort: 3000, label: 'web' }],
};

/** Commit what the kind has on its default branch, before the repository is hosted. */
export function commitSetupFiles(cwd: string, kind: SeedSetup): void {
  const file = path.join(cwd, '.agent-hub', 'ci.yaml');
  if (kind === 'stopped' || existsSync(file)) return;
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(
    file,
    buildStarterCiYaml(kind !== 'fresh' ? { setup: ['npm ci'], test: 'npm test', lint: '' } : null),
  );
  const git = (...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' });
  const commitAll = (message: string) => {
    git('add', '-A');
    git(
      ...['-c', 'user.name=Agent Hub Preview', '-c', 'user.email=preview@example.com'],
      ...['commit', '-q', '-m', message],
    );
  };
  commitAll('Add the CI config');
  if (kind === 'deleted') {
    rmSync(file);
    commitAll('Delete the CI config');
  }
}

/** Store the rest, once. The project has its repository, its agents and its settings. */
export async function seedSetupStatus(projectId: string, kind: SeedSetup): Promise<void> {
  const db = getDb();
  if (kind === 'deleted') {
    // Without a change of its own to merge, or the list would say it waits for that.
    const at = Date.now() - 24 * 60 * 60_000;
    db.prepare(
      `INSERT OR IGNORE INTO setup_records
         (project_id, kind, session_id, agent_id, status, finalize_status, started_at,
          accepted_at, ended_at)
       VALUES (?, 'finalize', ?, ?, 'complete', 'not_needed', ?, ?, ?)`,
    ).run(projectId, `${projectId}-earlier-setup`, `${projectId}-dev`, at - 60_000, at, at);
    return;
  }
  const checked = db.prepare('SELECT 1 FROM qa_readiness_checks WHERE project_id = ?');
  if (kind === 'fresh' || checked.get(projectId)) return;
  const project = findProject(projectId)!;
  project.prEnv = { ...project.prEnv, devServer: DEV_SERVER } as typeof project.prEnv;
  project.browserToolsDefaultEnabled = true;
  if (kind === 'ready') project.finalizeQa = { mode: 'advisory' };
  saveProjects();
  const now = Date.now();
  const commit = (await defaultBranchCommit(project))!;

  if (kind === 'ready') {
    getStmts().upsertDefaultBranchCiState.run(
      projectId,
      commit.branch,
      commit.headSha,
      null,
      'succeeded',
      null,
      now,
    );
    if (listRumClients(projectId).length === 0) {
      const source = createLogSource({ projectId, name: 'web' }, now);
      insertLogRecords(
        [{ projectId, sourceId: source.id, timeUnixNano: now * 1e6, body: 'Server started' }],
        now,
      );
      mintRumClient(projectId, 'web');
      db.prepare(
        `INSERT INTO session_replays (id, project_id, storage_kind, storage_key)
         VALUES (?, ?, 'local', 'setup-status-preview')`,
      ).run(randomUUID(), projectId);
    }
  } else {
    db.prepare(
      `INSERT OR REPLACE INTO setup_records
         (project_id, kind, session_id, agent_id, status, reason, detail, started_at, ended_at)
       VALUES (?, 'finalize', ?, ?, 'stopped', 'no_test_command', ?, ?, ?)`,
    ).run(
      projectId,
      `${projectId}-earlier-setup`,
      `${projectId}-dev`,
      'The repository has a README and no test script.',
      now - 60_000,
      now,
    );
  }

  // Last, because it says that the rest is there.
  const org = currentDbHandle();
  const reading = await readFinalizeQaSetup(project, commit, org);
  const level: QaReadinessLevel = kind === 'ready' ? 'testable' : 'none';
  const boot: QaReadinessCheckResult =
    kind === 'ready'
      ? { id: 'boot', status: 'passed', detail: 'The app started.', nextStep: null }
      : {
          ...{ id: 'boot', status: 'failed' },
          detail: 'npm run dev ended with "Missing script: dev".',
          nextStep: 'Correct the start command of the dev server.',
        };
  db.prepare(
    `INSERT INTO qa_readiness_checks
       (id, project_id, branch, head_sha, status, step, level, checks, fingerprint,
        created_at, finished_at)
     VALUES (?, ?, ?, ?, 'finished', 'boot', ?, ?, ?, ?, ?)`,
  ).run(
    randomUUID(),
    projectId,
    commit.branch,
    commit.headSha,
    level,
    JSON.stringify([boot]),
    await qaSetupFingerprint(project, reading, commit, org),
    now - 60_000,
    now,
  );
}

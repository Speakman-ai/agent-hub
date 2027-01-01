/**
 * What a self-running project has set up and what is missing. The launch run and
 * `GET /api/projects/:projectId/setup-status` read the same rows from
 * {@link readSetupStatus}; the rows are registered in `setup-status-registry.ts`.
 *
 * Every row is worked out from the default branch, the project's settings and the
 * database. The record of an unattended setup only adds to the reason, so a setup
 * that completed and was deleted since is missing.
 */
import { currentDbHandle, type DbHandle } from './db.js';
import { worktreeGitRunner } from './finalize/base-drift.js';
import { defaultBranchCommit, type QaSetupCommit } from './finalize/qa-setup.js';
import {
  setupItems,
  type SetupCheckContext,
  type SetupCheckResult,
  type SetupItem,
} from './setup-status-registry.js';
import './setup-status/finalize-checks.js';
import './setup-status/dev-server.js';
import './setup-status/qa-readiness.js';
import './setup-status/production-environment.js';
import './setup-status/deploy-trigger.js';
import './setup-status/production-database.js';
import './setup-status/custom-domain.js';
import './setup-status/app-email.js';
import './setup-status/outreach-gmail.js';
import './setup-status/stripe-account.js';
import './setup-status/billing-plans.js';
import './setup-status/logs.js';
import './setup-status/infrastructure.js';
import './setup-status/session-replay.js';
import './setup-status/outreach.js';
import './setup-status/billing-baseline.js';
import type { Project } from './types.js';
import { readSetupRecords, readStoppedSetups, type SetupEndDeps } from './unattended-setup.js';
import type { SetupRecord, SetupRecords } from '../shared/utils/setupRecord.js';
import {
  setupRunNote,
  type SetupItemRun,
  type SetupStatusItem,
} from '../shared/utils/setupStatus.js';

export type SetupStatusDeps = SetupEndDeps;

/** Long enough for clients that poll together, short enough to notice a merge. */
export const SETUP_STATUS_CACHE_MS = 15_000;
const REASON_MAX = 500;

const cache = new Map<string, { key: string; at: number; rows: Promise<SetupStatusItem[]> }>();

const viewRun = (record: SetupRecord): SetupItemRun => ({
  status: record.status,
  reason: record.reason,
  detail: record.detail,
  sessionId: record.sessionId,
  agentId: record.agentId,
  startedAt: record.startedAt,
  endedAt: record.endedAt,
  mergedAt: record.finalize.mergedAt,
});

/** `git show` fails the same way for a missing file and a broken repository. */
async function fileAtCommit(commit: QaSetupCommit, file: string): Promise<string | null> {
  const git = worktreeGitRunner(commit.repoPath);
  const listed = await git(['ls-tree', '--name-only', commit.headSha, '--', file]);
  return listed.trim() ? git(['show', `${commit.headSha}:${file}`]) : null;
}

function noteFor(result: SetupCheckResult, record: SetupRecord | null): string | null {
  if (!record) return null;
  const waits = record.finalize.status === 'passed' && !record.finalize.mergedAt;
  if (record.status === 'complete' && waits) return 'The setup change is not merged yet.';
  return setupRunNote(result.state, viewRun(record));
}

async function checkItem(
  item: SetupItem,
  ctx: SetupCheckContext,
  unattended: boolean,
): Promise<{ row: SetupStatusItem; threw: boolean }> {
  const record = item.kind ? ctx.record(item.kind) : null;
  let result: SetupCheckResult;
  let threw = false;
  try {
    result = await item.check(ctx);
  } catch (err) {
    console.error(`[setup-status] ${item.id} of ${ctx.project.id} could not be read:`, err);
    result = { state: 'failing', reason: 'Agent Hub could not read this. Try again.' };
    threw = true;
  }
  const open = record?.status === 'running' || record?.status === 'finalizing';
  const helps = result.setupHelps ?? result.state === 'missing';
  return {
    threw,
    row: {
      id: item.id,
      label: item.label,
      state: result.state,
      reason: [result.reason, noteFor(result, record)]
        .filter(Boolean)
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, REASON_MAX),
      checkedAt: new Date().toISOString(),
      start:
        item.setupPath && helps && !open
          ? { path: item.setupPath, unattended: unattended && !!item.kind }
          : null,
      lastRun: record && viewRun(record),
    },
  };
}

async function checkAll(
  project: Project,
  org: DbHandle,
  records: SetupRecords,
): Promise<{ rows: SetupStatusItem[]; threw: boolean }> {
  let tip: Promise<QaSetupCommit | null> | undefined;
  const defaultBranch = () => (tip ??= defaultBranchCommit(project));
  const ctx: SetupCheckContext = {
    project,
    org,
    record: (kind) => records[kind],
    defaultBranch,
    readDefaultBranchFile: async (file) => {
      const commit = await defaultBranch();
      return commit && fileAtCommit(commit, file);
    },
  };
  const unattended = project.autonomy?.enabled === true;
  const checked = await Promise.all(setupItems().map((item) => checkItem(item, ctx, unattended)));
  return { rows: checked.map((c) => c.row), threw: checked.some((c) => c.threw) };
}

/**
 * The rows, or null for a project created without the self-running option. They
 * can be {@link SETUP_STATUS_CACHE_MS} old, except that a changed setting or setup
 * run counts at once. `fresh` looks at everything again, for a caller about to act.
 */
export async function readSetupStatus(
  deps: SetupStatusDeps,
  project: Project,
  opts: { fresh?: boolean } = {},
): Promise<SetupStatusItem[] | null> {
  if (!project.autonomy) return null;
  const org = currentDbHandle();
  const records = readSetupRecords(deps, project, org);
  // Another org can have a project with the same id.
  const slot = `${org.db.name}:${project.id}`;
  const key = JSON.stringify([
    records,
    project.autonomy.enabled,
    project.prEnv?.devServer,
    project.finalizeQa,
    setupItems().map((i) => i.id),
  ]);
  const known = cache.get(slot);
  if (!opts.fresh && known?.key === key && Date.now() - known.at < SETUP_STATUS_CACHE_MS) {
    return known.rows;
  }
  const checking = checkAll(project, org, records);
  const entry = { key, at: Date.now(), rows: checking.then((c) => c.rows) };
  cache.set(slot, entry);
  const forget = () => {
    if (cache.get(slot) === entry) cache.delete(slot);
  };
  // What could not be read is no answer to keep.
  checking.then((c) => c.threw && forget(), forget);
  return entry.rows;
}

/** Setups whose last unattended run stopped and that are still not there. */
export async function readStoppedSetupItems(project: Project): Promise<SetupStatusItem[]> {
  const org = currentDbHandle();
  const stopped = readStoppedSetups(project, org);
  if (!project.autonomy || Object.keys(stopped).length === 0) return [];
  const records = {
    ...{ finalize: null, dev_server: null, qa: null, replay: null },
    ...stopped,
  } satisfies SetupRecords;
  const { rows } = await checkAll(project, org, records);
  return rows.filter(
    (row) => row.lastRun?.status === 'stopped' && ['missing', 'failing'].includes(row.state),
  );
}

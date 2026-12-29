/**
 * A session whose branch conflicts with main for real, so pressing Finalize
 * makes its own rebase stop and ask the session. The branch starts one commit
 * behind main (collisions.ts) and rewrites a line that commit rewrote too.
 */
import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { getDb } from '../db.js';
import type { SessionRow } from '../types.js';
import {
  CHECKLIST,
  CHECKLIST_FIRST,
  CHECKLIST_FIRST_ON_MAIN,
  fixtureMainBeforeItMoved,
} from './collisions.js';
import {
  CHECKLIST_FIRST_IN_SESSION,
  REBASE_CONFLICT_SESSION_NAME as SESSION_NAME,
} from './fixture.js';
import { fixtureAgentId, type HubRequest } from './seed.js';

const execFileAsync = promisify(execFile);

/** Set in the worktree once the commit exists, so a restart leaves later work alone. */
const SEEDED_REF = 'refs/agent-hub/preview-fixture/rebase-conflict';

/** Returns false when the commit is there already or the repo is not the fixture's. */
export async function seedFixtureRebaseConflict(opts: {
  request: HubRequest;
  projectId: string;
}): Promise<boolean> {
  const { request, projectId } = opts;
  const before = await fixtureMainBeforeItMoved(opts);
  if (!before) return false;
  const findSession = () =>
    getDb()
      .prepare('SELECT * FROM sessions WHERE agent_id = ? AND name = ?')
      .get(fixtureAgentId(projectId, 'dev'), SESSION_NAME) as SessionRow | undefined;
  const session = findSession();
  if (!session) throw new Error(`Preview fixture: no session "${SESSION_NAME}"`);

  const res = await request('POST', `/api/sessions/${session.id}/workspace/ensure`);
  const cwd = findSession()?.worktree_path;
  if (res.status !== 200 || !cwd) {
    throw new Error(
      `Preview fixture: worktree of "${SESSION_NAME}": ${res.status} ${JSON.stringify(res.body)}`,
    );
  }
  const git = async (...args: string[]): Promise<string> =>
    (await execFileAsync('git', args, { cwd, timeout: 60_000 })).stdout.trim();
  if (await git('for-each-ref', SEEDED_REF)) return false;

  // A new worktree holds main's last commit only. Without the one before it the
  // branch and main share no history, and Finalize skips the rebase.
  if ((await git('rev-parse', '--is-shallow-repository')) === 'true') {
    await git('fetch', '--quiet', '--unshallow', 'origin');
  }
  await git('reset', '--hard', '--quiet', before);
  const file = path.join(cwd, CHECKLIST);
  const text = await readFile(file, 'utf8');
  if (!text.includes(CHECKLIST_FIRST) || text.includes(CHECKLIST_FIRST_ON_MAIN)) {
    throw new Error(`Preview fixture: ${CHECKLIST} is not as it was before main moved`);
  }
  await writeFile(file, text.replace(CHECKLIST_FIRST, CHECKLIST_FIRST_IN_SESSION));
  await git('add', '--', CHECKLIST);
  await git('commit', '--quiet', '-m', 'Read the newest incidents first');
  await git('update-ref', SEEDED_REF, 'HEAD');
  return true;
}

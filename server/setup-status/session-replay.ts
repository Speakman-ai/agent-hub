/**
 * Session replay. Ready: the project has a live recording key and a stored
 * recording. Missing: one of the two is not there. Never failing, as for logs.
 */
import { withDbHandle } from '../db.js';
import { listRumSessionsByProject } from '../replays/rum-session-store.js';
import { listRumClients } from '../rum-clients-store.js';
import {
  registerSetupItem,
  type SetupCheckContext,
  type SetupCheckResult,
} from '../setup-status-registry.js';

function checkSessionReplay({ project, org }: SetupCheckContext): SetupCheckResult {
  if (withDbHandle(org, () => listRumClients(project.id)).length === 0) {
    return { state: 'missing', reason: 'The project has no key for recording sessions.' };
  }
  const last = [
    listRumSessionsByProject(org.stmts, project.id, 1)[0]?.updated_at,
    // Recordings sent as one file have no session row.
    (
      org.db
        .prepare(
          `SELECT updated_at FROM session_replays WHERE project_id = ?
            ORDER BY created_at DESC LIMIT 1`,
        )
        .get(project.id) as { updated_at: string } | undefined
    )?.updated_at,
  ]
    .filter((at) => !!at)
    .sort()
    .at(-1);
  return last
    ? { state: 'ready', reason: `The last recording arrived on ${last.slice(0, 10)}.` }
    : { state: 'missing', reason: 'There is a recording key, but no recording is stored.' };
}

registerSetupItem({
  id: 'session_replay',
  label: 'Session replay',
  order: 80,
  check: checkSessionReplay,
  setupPath: 'rum/setup-wizard',
});

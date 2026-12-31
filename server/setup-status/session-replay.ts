/**
 * Session replay. Ready: a recorder in the app has reported with the project's key, or
 * a recording is stored. A recorder sends one only when something fails, so an app that
 * works has none. Missing: no key, or nothing has reported with it. Never failing: an
 * app without visitors is silent too.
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
  const keys = withDbHandle(org, () => listRumClients(project.id));
  if (keys.length === 0) {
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
  if (last)
    return { state: 'ready', reason: `The last recording arrived on ${last.slice(0, 10)}.` };
  const seen = keys
    .flatMap((k) => k.lastUsedAt ?? [])
    .sort()
    .at(-1);
  return seen
    ? {
        state: 'ready',
        reason: `The recorder last reported on ${seen.slice(0, 10)}. It sends a recording when something fails.`,
      }
    : {
        state: 'missing',
        reason: 'There is a recording key, but no recorder has reported with it.',
      };
}

registerSetupItem({
  id: 'session_replay',
  label: 'Session replay',
  order: 80,
  check: checkSessionReplay,
  setupPath: 'rum/setup-wizard',
  kind: 'replay',
});

/**
 * Who answers each per-session route for a desktop runner row: the local copy
 * of a Hub session this computer runs (`project_link_runner_sessions`).
 *
 * The Hub owns that session: its row, transcript, settings, Finalize and
 * review records. A request goes to the Hub unless its route is listed
 * `local` here, which is only for surfaces whose data lives on this machine
 * (the worktree, its processes, what the turn's agent writes to this server).
 * True local sessions never consult this table; they are always served here.
 *
 * Every route registered under `/api/sessions/:sessionId` or
 * `/api/messages/:messageId` must be listed (`hub-gateway-session-routes.test.ts`
 * walks the app and fails on a missing or stale entry). When unsure, use `hub`.
 */

export type SessionRouteOwner = 'hub' | 'local';

/** `METHOD path` as Express registers it (`_ALL` for `router.all`). */
export const SESSION_ROUTE_OWNERS: Readonly<Record<string, SessionRouteOwner>> = {
  // The session row and its settings.
  'GET /api/sessions/:sessionId': 'hub',
  'PATCH /api/sessions/:sessionId': 'hub',
  'DELETE /api/sessions/:sessionId': 'hub',
  'PUT /api/sessions/:sessionId/ask-mode': 'hub',
  // Same as the chat socket's cancel frame, which a runner row forwards to the Hub.
  'POST /api/sessions/:sessionId/cancel': 'hub',
  'PATCH /api/sessions/:sessionId/correction-check': 'hub',
  'PUT /api/sessions/:sessionId/engine': 'hub',
  'PUT /api/sessions/:sessionId/folder': 'hub',
  'PUT /api/sessions/:sessionId/linked-design': 'hub',
  'PUT /api/sessions/:sessionId/linked-epic': 'hub',
  'PUT /api/sessions/:sessionId/mode': 'hub',
  'PUT /api/sessions/:sessionId/model': 'hub',
  'PUT /api/sessions/:sessionId/orchestration': 'hub',
  'PUT /api/sessions/:sessionId/react-loop': 'hub',
  'PUT /api/sessions/:sessionId/reasoning-effort': 'hub',
  'PUT /api/sessions/:sessionId/target-branch': 'hub',
  // The Hub refuses this for a desktop-run session with how to do it instead.
  'PUT /api/sessions/:sessionId/worktree-branch': 'hub',
  'POST /api/sessions/:sessionId/agents': 'hub',
  'DELETE /api/sessions/:sessionId/agents/:participantId': 'hub',
  'PUT /api/sessions/:sessionId/agents/:participantId/engine': 'hub',
  'PUT /api/sessions/:sessionId/agents/:participantId/model': 'hub',
  'DELETE /api/sessions/:sessionId/sidebar': 'hub',
  'GET /api/sessions/:sessionId/sidebar': 'hub',
  'POST /api/sessions/:sessionId/sidebar': 'hub',

  // Agreed on the session's card, which is on the Hub's board.
  'GET /api/sessions/:sessionId/acceptance-cases': 'hub',
  'PUT /api/sessions/:sessionId/acceptance-cases': 'hub',
  'POST /api/sessions/:sessionId/acceptance-cases/draft': 'hub',
  'POST /api/sessions/:sessionId/acceptance-cases/approve': 'hub',
  'POST /api/sessions/:sessionId/acceptance-cases/not-needed': 'hub',

  // Transcript, turns and history.
  'GET /api/sessions/:sessionId/messages': 'hub',
  'GET /api/messages/:messageId/events': 'hub',
  'GET /api/sessions/:sessionId/queue': 'hub',
  'GET /api/sessions/:sessionId/checkpoints': 'hub',
  'PATCH /api/sessions/:sessionId/checkpoints/:uuid': 'hub',
  'POST /api/sessions/:sessionId/rewind': 'hub',
  'POST /api/sessions/:sessionId/restore': 'hub',
  'GET /api/sessions/:sessionId/summary': 'hub',
  'POST /api/sessions/:sessionId/summarize': 'hub',
  'POST /api/sessions/:sessionId/follow-up': 'hub',
  'POST /api/sessions/:sessionId/forward': 'hub',
  'POST /api/sessions/:sessionId/forward-check': 'hub',
  'POST /api/sessions/:sessionId/move': 'hub',
  // Only a true Local session moves this way; it answers 400 for a runner row.
  'POST /api/sessions/:sessionId/move-to-hub': 'local',
  'GET /api/sessions/:sessionId/context-usage': 'hub',
  'GET /api/sessions/:sessionId/skill-invocations': 'hub',
  'GET /api/sessions/:sessionId/progress': 'hub',
  'GET /api/sessions/:sessionId/board-progress': 'hub',
  'GET /api/sessions/:sessionId/spawned': 'hub',
  'GET /api/sessions/:sessionId/delegations': 'hub',
  'GET /api/sessions/:sessionId/handoffs': 'hub',
  'GET /api/sessions/:sessionId/epic-close-impact': 'hub',
  'POST /api/sessions/:sessionId/start-epic': 'hub',
  'POST /api/sessions/:sessionId/extract-skill': 'hub',
  'GET /api/sessions/:sessionId/orchestrate-launch': 'hub',
  'PUT /api/sessions/:sessionId/orchestrate-launch': 'hub',
  'POST /api/sessions/:sessionId/orchestrate-launch/cancel': 'hub',

  // Shipping. Finalize runs on the Hub; it asks this machine for what it needs.
  'POST /api/sessions/:sessionId/ship': 'hub',
  'POST /api/sessions/:sessionId/discard-changes': 'hub',
  'GET /api/sessions/:sessionId/finalize-runs/latest': 'hub',
  'GET /api/sessions/:sessionId/finalize-qa': 'hub',
  'GET /api/sessions/:sessionId/finalize-qa/environments/:environmentId/log': 'hub',
  'GET /api/sessions/:sessionId/finalize-qa/:qaRunId/screenshots/:artifactId': 'hub',
  'GET /api/sessions/:sessionId/finalize-readiness': 'hub',
  'GET /api/sessions/:sessionId/finalize-ship-gate': 'hub',
  'GET /api/sessions/:sessionId/finalize-ship-state': 'hub',
  'POST /api/sessions/:sessionId/finalize/dispute-ruling': 'hub',
  'POST /api/sessions/:sessionId/finalize/convergence-choice': 'hub',
  'GET /api/sessions/:sessionId/finalize/landing-waits/:messageId': 'hub',
  'POST /api/sessions/:sessionId/epic-manager-message': 'hub',
  'POST /api/sessions/:sessionId/finalize-findings/:findingId/replies': 'hub',
  // The Hub keeps the review record and sends the reviewer run to this
  // machine over the runner's `review-turn` capability.
  'GET /api/sessions/:sessionId/on-demand-review': 'hub',
  'POST /api/sessions/:sessionId/on-demand-review': 'hub',
  'GET /api/sessions/:sessionId/on-demand-review/branches': 'hub',
  'POST /api/sessions/:sessionId/on-demand-review/cancel': 'hub',

  // Machine-owned: the worktree and what reads it.
  'GET /api/sessions/:sessionId/worktree-changes': 'local',
  'GET /api/sessions/:sessionId/changes': 'local',
  'GET /api/sessions/:sessionId/changes/commits': 'local',
  'GET /api/sessions/:sessionId/changes/commits/:sha': 'local',
  'GET /api/sessions/:sessionId/changes/commits/:sha/diff': 'local',
  'GET /api/sessions/:sessionId/changes/diff': 'local',
  'GET /api/sessions/:sessionId/files': 'local',
  'GET /api/sessions/:sessionId/file': 'local',
  'PUT /api/sessions/:sessionId/file': 'local',
  'GET /api/sessions/:sessionId/git-branch': 'local',
  'GET /api/sessions/:sessionId/design-files': 'local',
  'POST /api/sessions/:sessionId/workspace/ensure': 'local',
  // Its evidence is this machine's preview screenshots (artifacts) and diff.
  'GET /api/sessions/:sessionId/verification': 'local',

  // Machine-owned: processes the turn starts here.
  'GET /api/sessions/:sessionId/background-shells': 'local',
  'POST /api/sessions/:sessionId/background-shells': 'local',
  'GET /api/sessions/:sessionId/background-shells/:shellId': 'local',
  'GET /api/sessions/:sessionId/background-shells/:shellId/logs': 'local',
  'POST /api/sessions/:sessionId/background-shells/:shellId/stop': 'local',
  'POST /api/sessions/:sessionId/background-shells/watch/cancel': 'local',
  // The script browser runs beside the agent's scripts, on the machine running the CLI.
  'POST /api/sessions/:sessionId/script-browser': 'local',
  'GET /api/sessions/:sessionId/preview/processes': 'local',
  '_ALL /api/sessions/:sessionId/preview/proxy': 'local',
  '_ALL /api/sessions/:sessionId/preview/proxy/*': 'local',
  'POST /api/sessions/:sessionId/preview/start': 'local',
  'GET /api/sessions/:sessionId/preview/state': 'local',
  'POST /api/sessions/:sessionId/preview/stop': 'local',
  'POST /api/sessions/:sessionId/preview/ticket': 'local',
  'PUT /api/sessions/:sessionId/preview/viewing': 'local',
  'GET /api/sessions/:sessionId/chrome-connect': 'local',
  'POST /api/sessions/:sessionId/chrome-connect/cancel': 'local',
  'GET /api/sessions/:sessionId/pollers': 'local',
  'POST /api/sessions/:sessionId/pollers': 'local',
  'POST /api/sessions/:sessionId/pollers/:id/stop': 'local',
  'POST /api/sessions/:sessionId/pollers/:id/resume': 'local',

  // Machine-owned: what the turn's agent stores on and reads from this server.
  'GET /api/sessions/:sessionId/artifacts': 'local',
  'POST /api/sessions/:sessionId/artifacts': 'local',
  'DELETE /api/sessions/:sessionId/artifacts/:artifactId': 'local',
  'GET /api/sessions/:sessionId/artifacts/:artifactId/content': 'local',
  // The agent consumes the submitted secret from this server.
  'GET /api/sessions/:sessionId/credential-requests/:requestId': 'local',
  'PUT /api/sessions/:sessionId/credential-requests/:requestId': 'local',
  'POST /api/sessions/:sessionId/credential-requests/:requestId/consume': 'local',
  // Called by the turn's PreToolUse hook, which holds the approval here.
  'POST /api/sessions/:sessionId/tool-approval': 'local',
};

interface CompiledRoute {
  method: string;
  re: RegExp;
}

function compile(path: string): RegExp {
  const body = path
    .split('/')
    .map((seg) =>
      seg === '*'
        ? '.*'
        : seg.startsWith(':')
          ? '[^/]+'
          : seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
    )
    .join('/');
  return new RegExp(`^${body}/?$`);
}

const LOCAL_ROUTES: CompiledRoute[] = Object.entries(SESSION_ROUTE_OWNERS)
  .filter(([, owner]) => owner === 'local')
  .map(([key]) => {
    const space = key.indexOf(' ');
    return { method: key.slice(0, space), re: compile(key.slice(space + 1)) };
  });

/**
 * Who answers this request on a runner row. `path` is the full pathname
 * (`/api/sessions/<id>/...`). Anything not listed local, including a path no
 * route matches, belongs to the Hub.
 */
export function runnerSessionRouteOwner(method: string, path: string): SessionRouteOwner {
  const m = method.toUpperCase() === 'HEAD' ? 'GET' : method.toUpperCase();
  return LOCAL_ROUTES.some((r) => (r.method === '_ALL' || r.method === m) && r.re.test(path))
    ? 'local'
    : 'hub';
}

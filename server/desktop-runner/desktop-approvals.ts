/**
 * The desktop app's side of the `approval` tool in a session it runs for a Hub.
 *
 * The Hub says on each turn who decides (`HubTurnFrame.approvals`). `local`
 * keeps the request here: saved rules on this computer, then its person.
 * `hub` sends it to the Hub, which hands back what is not on the project's
 * list. When the Hub cannot decide a request that is its to decide, the
 * action is refused, never allowed.
 *
 * A Hub that says nothing is too old to take requests. The project is then
 * looked up there, and an action on its list is refused.
 */
import type { TurnApprovals } from '../../shared/utils/desktopRunnerProtocol.js';
import { kindOfAction } from '../always-ask-kinds.js';
import {
  parseApprovalInput,
  type ApprovalReActInput,
  type ApprovalStepOutcome,
  type ParsedApprovalInput,
} from '../approval-requests.js';
import { remoteHubFetch } from '../remote-hubs.js';

export type HubApprovalResult =
  | { ok: true; outcome: 'local' }
  | { ok: true; outcome: ApprovalStepOutcome }
  /** `dropped`: the connection ended after the request went out. */
  | { ok: false; error: string; dropped?: boolean; stopped?: boolean };

export interface HubApprovalClient {
  /** What the session's Hub said on its latest turn; null when it said nothing. */
  decidedBy(sessionId: string): TurnApprovals | null;
  request(
    sessionId: string,
    input: ParsedApprovalInput,
    opts?: { isCancelled?: () => boolean },
  ): Promise<HubApprovalResult>;
  /** The Hub project of the session's latest turn. */
  projectOf(sessionId: string): { hubUrl: string; projectId: string } | null;
}

let client: HubApprovalClient | null = null;

export function setHubApprovalClient(next: HubApprovalClient | null): void {
  client = next;
}

const LIST_TIMEOUT_MS = 15_000;

/**
 * The kinds a Hub project always asks about, or null when it has no such list:
 * it was created without the self-running option, or its Hub predates the list
 * and answers with a 404 or the web app's page. Throws when the Hub cannot say.
 */
export async function fetchAlwaysAsk(
  hubUrl: string,
  projectId: string,
  fetchHub: typeof remoteHubFetch = remoteHubFetch,
): Promise<string[] | null> {
  const res = await fetchHub(
    hubUrl,
    `/api/projects/${encodeURIComponent(projectId)}/autonomy/always-ask`,
    { signal: AbortSignal.timeout(LIST_TIMEOUT_MS) },
  );
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`the Hub answered HTTP ${res.status}`);
  if (/^text\/html\b/i.test(res.headers.get('content-type') ?? '')) return null;
  const { alwaysAsk } = (await res.json()) as { alwaysAsk: Array<{ kind: string; asks: boolean }> };
  return alwaysAsk.filter((k) => k.asks).map((k) => k.kind);
}

function refused(p: ParsedApprovalInput, why: string, hostDetail: string): ApprovalStepOutcome {
  return {
    markdown: [
      '## Approval',
      '',
      `\`${p.action}\` on ${p.target} was not approved: ${why}. Do not perform it or look for another way. Tell the human in chat what you did not do and why.`,
    ].join('\n'),
    hostExit: 1,
    hostDetail,
  };
}

export async function runDesktopRunApproval(
  input: ApprovalReActInput,
  sessionId: string,
  deps: {
    /** Ask on this computer, as for a session of its own. */
    local: () => Promise<ApprovalStepOutcome>;
    isCancelled?: () => boolean;
    hub?: HubApprovalClient | null;
    alwaysAskOf?: typeof fetchAlwaysAsk;
  },
): Promise<ApprovalStepOutcome> {
  const hub = deps.hub ?? client;
  const decidedBy = hub?.decidedBy(sessionId) ?? null;
  if (decidedBy === 'local') return deps.local();
  const parsed = parseApprovalInput(input);
  if ('error' in parsed) return parsed.error;

  if (hub && decidedBy === 'hub') {
    if (deps.isCancelled?.()) {
      return refused(parsed, 'the user stopped this turn', 'cancelled_before_request');
    }
    const r = await hub.request(sessionId, parsed, { isCancelled: deps.isCancelled });
    if (r.ok) return r.outcome === 'local' ? deps.local() : r.outcome;
    if (r.stopped) return refused(parsed, r.error, 'aborted:stopped');
    if (!r.dropped) return refused(parsed, r.error, 'hub_unavailable');
    return {
      markdown: [
        '## Approval',
        '',
        `\`${parsed.action}\` on ${parsed.target} is not approved yet: the connection to the Hub ended while it waited for a person. If they were asked, the request is still open there and this session is started again with the answer. Do not perform it or look for another way.`,
      ].join('\n'),
      hostExit: 0,
      hostDetail: 'waiting_for_person',
    };
  }

  // Not an action any project's list could name.
  if (!kindOfAction(parsed.action, () => true)) return deps.local();
  const project = hub?.projectOf(sessionId) ?? null;
  let kinds: string[] | null;
  try {
    if (!project) throw new Error('this session is not connected to its Hub');
    kinds = await (deps.alwaysAskOf ?? fetchAlwaysAsk)(project.hubUrl, project.projectId);
  } catch (err) {
    return refused(
      parsed,
      `this computer could not check which actions the project always asks a person about (${(err as Error)?.message || 'unknown error'})`,
      'hub_unavailable',
    );
  }
  const asked = kinds;
  if (!asked || !kindOfAction(parsed.action, (id) => asked.includes(id))) return deps.local();
  return refused(
    parsed,
    'this project always asks a person before it, and its Hub is too old to take the request from a desktop app. The Hub needs updating',
    'hub_too_old',
  );
}

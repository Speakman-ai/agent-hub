/**
 * The site policy and approvals for devtools ops, behind one interface for
 * both kinds of session the desktop app's local server runs:
 *
 * - A local session: the local browser profile policy decides, and an
 *   approval is raised on this server and shows in its panel.
 * - A desktop-run session of a cloud project: the session's Hub decides, with
 *   the owner's browser profile policy there, and raises the approval there,
 *   where the Code mode panel, the web app and mobile show it. The machine
 *   asks the Hub per op; nothing is cached here, so a new block rule or an
 *   Always allow takes effect on the next op.
 *
 * Each op takes one `snapshot()` for its synchronous site checks (every tab,
 * frame and record URL it reads) and calls `authorize()` for an action that
 * may need a human's yes. The tool code never asks which kind of session it
 * serves.
 *
 * Loopback (127.0.0.0/8, ::1, localhost and *.localhost, by literal host as
 * in browser-host-policy.ts) is open for every kind of op. A page with no
 * nameable site (about:blank, data:) is refused while a policy applies.
 * When the policy cannot be read (the Hub is unreachable or too old), every
 * other site is refused: never judged by a local policy instead.
 */
import {
  type BrowserDomainGate,
  type BrowserGateRequest,
  type BrowserGateResult,
} from '../browser-domain-policy.js';
import { normalizeBrowserLoginDomain } from '../browser-login-handoff.js';
import { hostWithinDomain } from '../approvals-store.js';
import { isLoopbackHost } from '../loopback-host.js';
import {
  devtoolsKindIsControl,
  devtoolsKindIsGated,
  type DevtoolsActionKind,
} from '../../shared/utils/devtoolsTool.js';
import type { SitePolicyEntry } from '../../shared/utils/desktopRunnerProtocol.js';

/** What the synchronous site checks of one op read. */
export interface DevtoolsSiteSnapshot {
  /** A policy applies, so a page with no nameable site is refused. */
  applies: boolean;
  /** The policy domain blocking `url`, or null. */
  blockedBy(url: string): string | null;
  /** Set when the policy could not be read: why. Every site off loopback is then refused. */
  unavailable?: string;
}

export const NO_SITE_POLICY: DevtoolsSiteSnapshot = { applies: false, blockedBy: () => null };

export interface DevtoolsSiteCheck {
  kind: DevtoolsActionKind;
  /** Approval action key; Always allow remembers (site, action). Starts with `devtools_`. */
  action: string;
  /** The page or request URL the action is about. */
  url: string;
  /** What the action does, for the approval card. */
  description: string;
}

export interface DevtoolsSitePolicy {
  snapshot(): Promise<DevtoolsSiteSnapshot>;
  /** Resolves once the action may run, or with the refusal the agent reads. */
  authorize(check: DevtoolsSiteCheck): Promise<BrowserGateResult>;
}

export type DevtoolsOriginClass = 'loopback' | 'site' | 'no_site';

/** Whether a URL is one of the user's local dev origins, which the agent may read freely. */
export function isLoopbackPageUrl(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    if (!host) return false;
    return isLoopbackHost(host) || host === 'localhost.' || host.endsWith('.localhost');
  } catch {
    return false;
  }
}

export function classifyDevtoolsOrigin(url: string): DevtoolsOriginClass {
  if (isLoopbackPageUrl(url)) return 'loopback';
  return /^https?:\/\//i.test(url.trim()) && normalizeBrowserLoginDomain(url) ? 'site' : 'no_site';
}

/**
 * What the gate is asked for an action: `open` on loopback, `no_site` for a
 * page with no site to judge, else the gate request. Reads and navigations
 * only meet block rules; sensitive reads and input also meet ask rules;
 * control kinds ask everywhere the human has not allowed.
 */
export function devtoolsGateRequest(
  check: DevtoolsSiteCheck,
): BrowserGateRequest | 'open' | 'no_site' {
  const origin = classifyDevtoolsOrigin(check.url);
  if (origin === 'loopback') return 'open';
  if (origin === 'no_site') return 'no_site';
  const control = devtoolsKindIsControl(check.kind);
  return {
    op: check.action,
    url: check.url,
    gated: devtoolsKindIsGated(check.kind),
    ...(control ? { askUnlessAllowed: true } : {}),
    description: check.description,
  };
}

function refusal(
  check: DevtoolsSiteCheck,
  why: string,
  hostDetail: string,
): Extract<BrowserGateResult, { proceed: false }> {
  const site = normalizeBrowserLoginDomain(check.url) ?? check.url.slice(0, 60);
  return {
    proceed: false,
    markdown: [
      `## Devtools: ${check.action} refused`,
      '',
      `${check.description} on ${site} was not performed: ${why} Do not retry it or reach the site another way. Tell the human in chat what you could not do.`,
    ].join('\n'),
    hostDetail,
    summary: `Refused: ${check.action} on ${site}`,
    halt: `devtools ${check.action} on ${site} was refused (${hostDetail})`,
  };
}

const NO_SITE_WHY =
  'the page has no site the host can identify (about:blank or data:), so the site policy cannot be checked.';

/** The snapshot of a local gate. No gate (no owner or project): no policy applies. */
export function gateSnapshot(gate: BrowserDomainGate | undefined): DevtoolsSiteSnapshot {
  const blockedBy = gate?.blockedBy;
  return blockedBy ? { applies: true, blockedBy } : NO_SITE_POLICY;
}

/** Run a check through a gate: the local one, or the Hub's own for a runner request. */
export async function authorizeWithGate(
  gate: BrowserDomainGate | undefined,
  check: DevtoolsSiteCheck,
): Promise<BrowserGateResult> {
  const req = devtoolsGateRequest(check);
  if (req === 'open') return { proceed: true, host: null };
  if (req === 'no_site') {
    return gate || devtoolsKindIsControl(check.kind)
      ? refusal(check, NO_SITE_WHY, 'unknown_origin')
      : { proceed: true, host: null };
  }
  if (!gate) {
    return devtoolsKindIsControl(check.kind)
      ? refusal(
          check,
          'it needs the human to allow it, and this session has no owner to ask.',
          'no_approver',
        )
      : { proceed: true, host: null };
  }
  return gate(req);
}

/** The local browser profile policy; approvals raise on this server. */
export function localDevtoolsSitePolicy(gate: BrowserDomainGate | undefined): DevtoolsSitePolicy {
  return {
    snapshot: async () => gateSnapshot(gate),
    authorize: (check) => authorizeWithGate(gate, check),
  };
}

/** The policy entry deciding `host`: the most specific domain covering it. */
export function resolvePolicyEntry(
  entries: readonly SitePolicyEntry[],
  host: string,
): SitePolicyEntry | null {
  let best: SitePolicyEntry | null = null;
  for (const entry of entries) {
    if (!hostWithinDomain(host, entry.domain)) continue;
    if (!best || entry.domain.length > best.domain.length) best = entry;
  }
  return best;
}

/** A snapshot over the owner's entries as the Hub sent them. */
export function entriesSnapshot(entries: readonly SitePolicyEntry[]): DevtoolsSiteSnapshot {
  return {
    applies: true,
    blockedBy: (url) => {
      const host = normalizeBrowserLoginDomain(url);
      if (!host) return null;
      const entry = resolvePolicyEntry(entries, host);
      return entry?.policy === 'block' ? entry.domain : null;
    },
  };
}

export type HubSitePolicyLookup =
  | { ok: true; entries: SitePolicyEntry[] }
  | { ok: false; error: string };

export type HubSiteAuthorizeResult =
  | { ok: true; result: BrowserGateResult }
  | { ok: false; error: string; stopped?: boolean };

/** The machine's line to a desktop-run session's Hub, from the runner host. */
export interface HubSitePolicyClient {
  /** The Hub said in the session's turn that it answers site policy requests. */
  supported(sessionId: string): boolean;
  lookup(sessionId: string): Promise<HubSitePolicyLookup>;
  /**
   * Ask the Hub's gate. Waits for the human when the Hub raises an approval.
   * `isCancelled` is polled while waiting; a Stop closes the request on the Hub.
   */
  authorize(
    sessionId: string,
    check: DevtoolsSiteCheck,
    opts?: { isCancelled?: () => boolean },
  ): Promise<HubSiteAuthorizeResult>;
}

export const HUB_TOO_OLD_REASON =
  "the session's Hub is too old to apply its site policy to the devtools tool. Update the Hub to read other sites";
export const HUB_UNREACHABLE_REASON = "the session's Hub could not be reached";

/** A desktop-run session's policy: the Hub decides, fail closed. */
export function hubDevtoolsSitePolicy(
  sessionId: string,
  client: HubSitePolicyClient | null,
  opts: { isCancelled?: () => boolean } = {},
): DevtoolsSitePolicy {
  const unavailable = (): string | null =>
    !client ? HUB_UNREACHABLE_REASON : client.supported(sessionId) ? null : HUB_TOO_OLD_REASON;
  return {
    async snapshot() {
      const why = unavailable();
      if (why) return { applies: true, blockedBy: () => null, unavailable: why };
      const r = await client!.lookup(sessionId);
      if (!r.ok) {
        return {
          applies: true,
          blockedBy: () => null,
          unavailable: `${HUB_UNREACHABLE_REASON} (${r.error})`,
        };
      }
      return entriesSnapshot(r.entries);
    },
    async authorize(check) {
      const req = devtoolsGateRequest(check);
      if (req === 'open') return { proceed: true, host: null };
      if (req === 'no_site') return refusal(check, NO_SITE_WHY, 'unknown_origin');
      const why = unavailable();
      if (why) {
        return refusal(
          check,
          `${why}.`,
          why === HUB_TOO_OLD_REASON ? 'hub_too_old' : 'hub_unreachable',
        );
      }
      const r = await client!.authorize(sessionId, check, opts);
      if (r.ok) return r.result;
      return r.stopped
        ? refusal(check, 'the user stopped this turn before it was approved.', 'cancelled')
        : refusal(check, `${HUB_UNREACHABLE_REASON} (${r.error}).`, 'hub_unreachable');
    },
  };
}

/**
 * The policy for a session's devtools ops: its Hub's for a desktop-run
 * session, else the local profile's. The one place that tells them apart.
 */
export function devtoolsSitePolicyFor(input: {
  sessionId: string;
  cloudRun: boolean;
  hub: HubSitePolicyClient | null;
  isCancelled?: () => boolean;
  localGate: () => BrowserDomainGate | undefined;
}): DevtoolsSitePolicy {
  return input.cloudRun
    ? hubDevtoolsSitePolicy(input.sessionId, input.hub, { isCancelled: input.isCancelled })
    : localDevtoolsSitePolicy(input.localGate());
}

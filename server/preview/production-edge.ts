/**
 * The Hub's side of the production edge, the machine visitors of production apps
 * reach (`docs/deployment/production-edge.md`).
 *
 * What other modules use:
 *   - {@link moveProductionTraffic}: send an app's visitors to another instance
 *   - {@link edgeProblem}: why the edge may not be doing what the Hub wants
 *
 * The edge asks for its configuration and the Hub holds the request open until there
 * is a new one. It is built from the database each time, and it is protective for
 * live apps, so neither a pause nor a switched-off pool stops it.
 */
import { randomBytes } from 'crypto';
import { hubSecretFingerprints } from '../hub-credentials.js';
import { secondaryHubReason } from '../second-hub.js';
import type { Project } from '../types.js';
import { makeProductionInstanceCurrent } from './production-environment.js';
import { getCurrentInstanceId, getInstance } from './production-environment-store.js';
import {
  forgetProjectDomains,
  onProductionDomainChange,
  servedNames,
} from './production-domains.js';
import {
  ensureAddressLabel,
  getEdgeState,
  listAddresses,
  setEdgeState,
} from './production-domains-store.js';
import { buildEdgeConfig, edgeConfigVersion, type EdgeApp } from './production-edge-config.js';
import { edgeSetup, publicEdge } from './production-edge-settings.js';
import { unsubscribeUpstream } from './production-email-settings.js';
import { clearPoolNotice, raisePoolNotice } from './production-host-pool.js';

const SECOND = 1000;
/** Held requests of the edge are answered at least this often. */
export const EDGE_HOLD_MS = 25 * SECOND;
/** Changes that come without {@link edgeChanged}, such as an app's new place, are seen this soon. */
const LOOK_EVERY_MS = 2 * SECOND;
/** The edge asks again as soon as it was answered. */
export const EDGE_SILENCE_MS = 5 * 60 * SECOND;

const SILENT_NOTICE = 'edge_silent';
const REFUSED_NOTICE = 'edge_refused';

export interface EdgeConfig {
  version: string;
  body: string;
}

/**
 * Every project that has an address, of all organizations, also before its app is
 * started for the first time. One that does not run gets the status page.
 */
function edgeApps(): EdgeApp[] {
  return listAddresses().map(({ label, ...key }) => {
    const current = getCurrentInstanceId(key.orgId, key.projectId);
    const i = current ? getInstance(current) : null;
    const runs = i && i.endedAt === null && i.stopRequestedAt === null;
    return {
      ...key,
      label,
      upstream: runs && i.edgeHost && i.edgePort ? { host: i.edgeHost, port: i.edgePort } : null,
      ...servedNames(key),
    };
  });
}

function hubSecrets(): { salt: string; fingerprints: string[] } {
  let salt = getEdgeState('salt');
  if (!salt) setEdgeState('salt', (salt = randomBytes(16).toString('hex')));
  return { salt, fingerprints: hubSecretFingerprints(salt) };
}

/** What the edge should have now. Null while it is not set up, or not as it should be. */
export function currentEdgeConfig(): EdgeConfig | null {
  const setup = edgeSetup();
  if (setup.state !== 'ready') return null;
  const { appsBase, acme, route53, limits } = setup.settings;
  const body = JSON.stringify(
    buildEdgeConfig({
      appsBase,
      acme,
      route53,
      limits,
      hubSecrets: hubSecrets(),
      apps: edgeApps(),
      unsubscribe: unsubscribeUpstream(),
    }),
  );
  return { version: edgeConfigVersion(body), body };
}

const waiting = new Set<() => void>();
/** Look now whether there is something new for the edge. */
export function edgeChanged(): void {
  for (const wake of [...waiting]) wake();
}

/** Resolves true once `ready` says so, asked after every change and every two seconds. */
async function until(ready: () => boolean, ms: number, signal?: AbortSignal): Promise<boolean> {
  const deadline = performance.now() + ms;
  for (;;) {
    if (ready()) return true;
    const left = deadline - performance.now();
    if (left <= 0 || signal?.aborted) return false;
    await new Promise<void>((resolve) => {
      const go = () => {
        clearTimeout(timer);
        waiting.delete(go);
        signal?.removeEventListener('abort', go);
        resolve();
      };
      const timer = setTimeout(go, Math.min(left, LOOK_EVERY_MS));
      waiting.add(go);
      signal?.addEventListener('abort', go);
    });
  }
}

/**
 * Answer the edge, which has loaded `loaded`. Resolves with a configuration to load,
 * or null when there is still nothing new.
 */
export async function nextEdgeConfig(
  loaded: string | null,
  opts: { signal?: AbortSignal; holdMs?: number; now?: () => number } = {},
): Promise<EdgeConfig | null> {
  setEdgeState('last_seen_at', String((opts.now ?? Date.now)()));
  if (loaded) {
    const isNew = getEdgeState('applied_version') !== loaded;
    if (isNew) setEdgeState('applied_version', loaded);
    // An edge that refused one goes on naming the one before, which settles nothing
    // unless that is what the Hub wants again.
    if (
      getEdgeState('refused_version') !== null &&
      (isNew || currentEdgeConfig()?.version === loaded)
    ) {
      setEdgeState('refused_version', null);
      setEdgeState('refused_error', null);
      clearPoolNotice(REFUSED_NOTICE);
    }
    edgeChanged();
  }
  let next: EdgeConfig | null = null;
  await until(
    () => {
      next = currentEdgeConfig();
      return next !== null && next.version !== loaded;
    },
    opts.holdMs ?? EDGE_HOLD_MS,
    opts.signal,
  );
  return next !== null && (next as EdgeConfig).version !== loaded ? next : null;
}

/** The edge could not load a configuration and goes on with the one before. */
export function recordRefusedConfig(version: string, error: string, now = Date.now()): void {
  setEdgeState('refused_version', version);
  setEdgeState('refused_error', error.slice(0, 2000));
  raisePoolNotice(
    REFUSED_NOTICE,
    'The production edge refused its configuration',
    `Apps answer as before, but changes such as a new domain or a new version do not reach visitors. ${error.slice(0, 500)}`,
    now,
  );
  edgeChanged();
}

export type MoveTrafficResult =
  | { ok: true }
  | {
      ok: false;
      reason: 'instance_not_live' | 'edge_not_set_up' | 'edge_refused' | 'edge_not_confirmed';
      message: string;
    };

/**
 * Send an app's visitors to `instanceId`, which has to be live, and resolve once the
 * edge does it. New requests go there from then on; requests and WebSockets that are
 * open finish on the instance they are on, so stop that one a while later. Calling it
 * with the earlier instance moves them back.
 *
 * After any failure but `instance_not_live` the new instance is still the one the Hub
 * wants, and the edge gets it when it can. Call it with the earlier instance to undo.
 */
export async function moveProductionTraffic(
  instanceId: string,
  opts: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<MoveTrafficResult> {
  const fail = (
    reason: Extract<MoveTrafficResult, { ok: false }>['reason'],
    message: string,
  ): MoveTrafficResult => ({ ok: false, reason, message });
  if (!makeProductionInstanceCurrent(instanceId)) {
    return fail('instance_not_live', 'The instance is not live, so visitors stay where they are.');
  }
  const wanted = currentEdgeConfig();
  if (!wanted) return fail('edge_not_set_up', 'This Hub has no production edge.');
  const i = getInstance(instanceId)!;
  if (!i.edgeHost) {
    return fail('edge_not_confirmed', 'The host has not said yet where the edge finds the app.');
  }
  edgeChanged();
  // Another app's change can overtake this one; any later version has both.
  const applied = () => {
    const now = currentEdgeConfig();
    const version = getEdgeState('applied_version');
    return version === wanted.version || version === now?.version;
  };
  const refused = () =>
    [wanted.version, currentEdgeConfig()?.version].includes(
      getEdgeState('refused_version') ?? undefined,
    );
  await until(() => applied() || refused(), opts.timeoutMs ?? 30 * SECOND, opts.signal);
  if (applied()) return { ok: true };
  return refused()
    ? fail('edge_refused', `The edge refused: ${getEdgeState('refused_error')}`)
    : fail('edge_not_confirmed', 'The edge has not confirmed the change.');
}

/**
 * Whether the edge has said since then which configuration it runs. It may have loaded
 * one and lost contact before it could say so. A caller that takes a change back sees
 * the version from before that as confirmed already, and has to wait for this as well.
 */
export const edgeReportedSince = (at: number): boolean =>
  Number(getEdgeState('last_seen_at') ?? 0) > at;

/** Null when the edge is in touch and has what the Hub wants. */
export function edgeProblem(now = Date.now()): string | null {
  const setup = edgeSetup();
  if (setup.state === 'invalid') return setup.problem;
  if (setup.state === 'off') return null;
  const seen = Number(getEdgeState('last_seen_at') ?? 0);
  if (!seen) return 'The production edge has not been in contact with the Hub yet.';
  if (now - seen >= EDGE_SILENCE_MS) {
    return 'The production edge is not in contact with the Hub. Apps keep the addresses they have, and changes wait.';
  }
  return getEdgeState('refused_version')
    ? 'The production edge refused its last configuration. Apps answer as before, and changes wait.'
    : null;
}

/** Once a minute: tell the Hub's owners when the edge has gone silent. */
export function watchEdge(startedAt: number, now = Date.now()): void {
  if (secondaryHubReason()) return;
  const setup = edgeSetup();
  const edge = publicEdge();
  setEdgeState('public', edge && JSON.stringify(edge));
  if (setup.state !== 'ready') {
    clearPoolNotice(SILENT_NOTICE);
    return;
  }
  const seen = Number(getEdgeState('last_seen_at') ?? 0);
  if (now - seen < EDGE_SILENCE_MS) return clearPoolNotice(SILENT_NOTICE);
  // It cannot have been in contact while the Hub was down.
  if (now - startedAt < EDGE_SILENCE_MS) return;
  raisePoolNotice(
    SILENT_NOTICE,
    'The production edge is not in contact with the Hub',
    seen
      ? 'Production apps go on with the addresses they have if the machine runs. New versions, moved apps and domains do not reach visitors until it is back.'
      : 'It has never been in contact, so no production app can be reached. Check that the machine started, that its token is the one in the Hub, and that it reaches the public address of the Hub.',
    now,
  );
}

/**
 * Once a minute: give every self-running project its address, for those created before
 * there were any, and take back the addresses of organizations that were deleted.
 * `projectsIn` throws when an organization's projects cannot be read now.
 */
export function syncAddresses(
  orgIds: readonly string[],
  projectsIn: (orgId: string) => readonly Project[],
): void {
  if (secondaryHubReason()) return;
  for (const orgId of orgIds) {
    try {
      for (const p of projectsIn(orgId)) {
        if (p.autonomy) ensureAddressLabel({ orgId, projectId: p.id });
      }
    } catch (err) {
      console.error(`[production-edge] reading the projects of ${orgId} failed:`, err);
    }
  }
  for (const { orgId, projectId } of listAddresses()) {
    if (!orgIds.includes(orgId)) forgetProjectDomains({ orgId, projectId });
  }
}

onProductionDomainChange(edgeChanged);

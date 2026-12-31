/**
 * Where the production edge sends the visitors of each app, by its own word. Leaf
 * module, so that whatever stops an instance can ask.
 *
 * The edge names the version of the configuration it runs. What that version says is
 * stored when it is handed out, so a version is never taken for more than it holds. One
 * that was handed out and not named yet may be loaded already. While the edge cannot say
 * which one it runs, nothing counts as confirmed.
 */
import { edgeSetup } from './production-edge-settings.js';
import { getEdgeState, setEdgeState, type ProjectKey } from './production-domains-store.js';
import type { ProductionInstance } from './production-environment-store.js';

export interface EdgeRoute {
  instanceId: string;
  /** `host:port`. No two open instances share one. */
  upstream: string;
}
/** By project. One without an entry gets the status page. */
export type EdgeRoutes = Record<string, EdgeRoute>;

interface Offer {
  version: string;
  routes: EdgeRoutes;
}

export const routeKey = ({ orgId, projectId }: ProjectKey): string => `${orgId}/${projectId}`;

export const upstreamOf = (i: ProductionInstance): string | null =>
  i.edgeHost && i.edgePort ? `${i.edgeHost}:${i.edgePort}` : null;

const offers = (): Offer[] => JSON.parse(getEdgeState('offered_routes') ?? '[]') as Offer[];
const saveOffers = (list: Offer[]): void =>
  setEdgeState('offered_routes', list.length ? JSON.stringify(list) : null);

/** Call it before the edge is answered. */
export function noteOffered(offer: Offer): void {
  const list = offers();
  if (!list.some((o) => o.version === offer.version)) saveOffers([...list, offer]);
}

/** The edge refused it, and goes on with what it had. */
export function noteRefused(version: string): void {
  const list = offers();
  if (list.some((o) => o.version === version)) {
    saveOffers(list.filter((o) => o.version !== version));
  }
}

/** The edge is in contact and does not know which configuration it runs. */
export function noteUnknown(now: number): void {
  if (getEdgeState('unknown_since') === null) setEdgeState('unknown_since', String(now));
}

/**
 * The edge runs `version` and nothing that was handed out besides. `wanted` is what the
 * Hub would hand out now. True when the edge did not run it before.
 */
export function noteApplied(version: string, wanted: () => Offer | null): boolean {
  const list = offers();
  const isNew = getEdgeState('applied_version') !== version;
  if (isNew || getEdgeState('applied_routes') === null) {
    let known = list.find((o) => o.version === version) ?? null;
    if (!known) {
      const now = wanted();
      known = now?.version === version ? now : null;
    }
    setEdgeState('applied_routes', known && JSON.stringify(known.routes));
  }
  if (isNew) setEdgeState('applied_version', version);
  if (list.length) saveOffers([]);
  setEdgeState('unknown_since', null);
  return isNew;
}

/** What the edge said it runs. `unknown` also for a version whose routes were not stored. */
function appliedRoutes(): EdgeRoutes | 'unknown' {
  if (getEdgeState('unknown_since') !== null) return 'unknown';
  if (getEdgeState('applied_version') === null) return {};
  const stored = getEdgeState('applied_routes');
  return stored === null ? 'unknown' : (JSON.parse(stored) as EdgeRoutes);
}

/** The edge confirmed that all visitors of the app get this instance. */
export function edgeSendsTo(i: ProductionInstance): boolean {
  const upstream = upstreamOf(i);
  const applied = appliedRoutes();
  if (upstream === null || applied === 'unknown') return false;
  const key = routeKey(i);
  return [applied, ...offers().map((o) => o.routes)].every((r) => r[key]?.upstream === upstream);
}

/** The edge has not ruled out that visitors get this instance. */
export function edgeMaySendTo(i: ProductionInstance): boolean {
  if (edgeSetup().state === 'off') return false;
  const applied = appliedRoutes();
  if (applied === 'unknown') return true;
  const upstream = upstreamOf(i);
  return [applied, ...offers().map((o) => o.routes)].some((routes) => {
    const route = routes[routeKey(i)];
    return route !== undefined && (route.instanceId === i.id || route.upstream === upstream);
  });
}

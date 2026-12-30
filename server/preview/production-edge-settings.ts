/**
 * What the operator set up once for the public addresses of production apps
 * (`ops/terraform/production-edge.tf`): the domain apps get their names under, the
 * edge's addresses, and the limits per app. Off without them.
 *
 * The apps base has to be another registered domain than the Hub's and the preview
 * base, or an app and the Hub could set cookies for each other.
 */
import { getDomain } from 'tldts';
import config from '../config.js';
import { secondaryHubReason } from '../second-hub.js';
import type { EdgeLimits } from './production-edge-config.js';
import { getEdgeState } from './production-domains-store.js';

/** What people need to reach an app and to point a domain at it. */
export interface PublicEdge {
  appsBase: string;
  ipv4: string;
  ipv6: string | null;
}

export interface EdgeSettings extends PublicEdge {
  acme: { email: string; directory: string };
  route53: { zoneId: string; region: string };
  limits: EdgeLimits;
  token: string;
}

export type EdgeSetup =
  | { state: 'off' }
  | { state: 'invalid'; problem: string }
  | { state: 'ready'; settings: EdgeSettings };

export const DEFAULT_EDGE_LIMITS: EdgeLimits = {
  appPerSecond: 200,
  visitorPerSecond: 30,
  maxBodyMb: 25,
};
const LETS_ENCRYPT = 'https://acme-v02.api.letsencrypt.org/directory';

const hostOf = (url: string | null | undefined): string | null => {
  try {
    return url ? new URL(url).hostname.toLowerCase() : null;
  } catch {
    return null;
  }
};

/** The registered domain, or the name itself when it has none, such as `localhost`. */
export const registeredDomain = (host: string): string => getDomain(host) ?? host;

/** Hosts of the Hub itself. No app may be served on their registered domains. */
export function hubHosts(): string[] {
  const base = config.previewSubdomainBase?.toLowerCase().split(':')[0];
  return [hostOf(config.publicUrl), base].filter((h): h is string => !!h);
}

/** The Hub's host that shares its registered domain with this name, or null. */
export const hubHostSharing = (host: string): string | null =>
  hubHosts().find((h) => registeredDomain(h) === registeredDomain(host)) ?? null;

export function edgeSetup(env: NodeJS.ProcessEnv = process.env): EdgeSetup {
  const read = (name: string): string => env[`AGENT_HUB_PRODUCTION_EDGE_${name}`]?.trim() ?? '';
  const count = (name: string, fallback: number): number => {
    const n = Number(read(name) || NaN);
    return Number.isInteger(n) && n > 0 ? n : fallback;
  };
  const appsBase = read('APPS_BASE').toLowerCase();
  if (!appsBase || secondaryHubReason(env)) return { state: 'off' };
  const shared = hubHostSharing(appsBase);
  if (shared) {
    return {
      state: 'invalid',
      problem: `The domain for apps, ${appsBase}, shares ${registeredDomain(appsBase)} with ${shared}, which is Agent Hub's own. Apps need a registered domain of their own, so that no cookie is shared.`,
    };
  }
  const settings: EdgeSettings = {
    appsBase,
    ipv4: read('IPV4'),
    ipv6: read('IPV6') || null,
    acme: { email: read('ACME_EMAIL'), directory: read('ACME_DIRECTORY') || LETS_ENCRYPT },
    route53: { zoneId: read('ZONE_ID'), region: read('REGION') },
    limits: {
      appPerSecond: count('APP_RPS', DEFAULT_EDGE_LIMITS.appPerSecond),
      visitorPerSecond: count('VISITOR_RPS', DEFAULT_EDGE_LIMITS.visitorPerSecond),
      maxBodyMb: count('MAX_BODY_MB', DEFAULT_EDGE_LIMITS.maxBodyMb),
    },
    token: read('TOKEN'),
  };
  const missing = [
    [settings.ipv4, 'IPV4'],
    [settings.acme.email, 'ACME_EMAIL'],
    [settings.route53.zoneId, 'ZONE_ID'],
    [settings.route53.region, 'REGION'],
    [settings.token, 'TOKEN'],
  ].flatMap(([value, name]) => (value ? [] : [`AGENT_HUB_PRODUCTION_EDGE_${name}`]));
  return missing.length
    ? { state: 'invalid', problem: `The Hub is missing ${missing.join(', ')}.` }
    : { state: 'ready', settings };
}

/**
 * The addresses to show. A second Hub has no edge and shows what its database says of
 * the live one's.
 */
export function publicEdge(): PublicEdge | null {
  const setup = edgeSetup();
  if (setup.state === 'ready') {
    const { appsBase, ipv4, ipv6 } = setup.settings;
    return { appsBase, ipv4, ipv6 };
  }
  if (setup.state === 'invalid' || !secondaryHubReason()) return null;
  const stored = getEdgeState('public');
  return stored ? (JSON.parse(stored) as PublicEdge) : null;
}

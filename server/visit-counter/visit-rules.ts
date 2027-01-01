/**
 * Which requests are a person opening a page, and what is kept of where they came from.
 * `docs/deployment/visitor-sources.md` states these rules for people.
 */
import { isbot } from 'isbot';
import type { SourceKind } from './visit-wire.js';

/** Every check of the Hub itself (health, security, outreach) names itself like this. */
export const HUB_AGENT_PREFIX = 'agent-hub-';

/** A program, by what it says of itself. One that poses as a browser is not recognized. */
export const isProgram = (agent: string): boolean =>
  !agent.trim() || agent.toLowerCase().startsWith(HUB_AGENT_PREFIX) || isbot(agent);

export interface Source {
  kind: SourceKind;
  name: string;
}

const OTHER: Source = { kind: 'other', name: '' };

/** Long numbers, hex, and long runs that mix letters and digits stand for one thing or person. */
const namesSomeone = (text: string): boolean =>
  /\d{7,}|[0-9a-f]{16,}/.test(text) ||
  text.split(/[._+-]/).some((part) => part.length >= 16 && /\d/.test(part) && /[a-z]/.test(part)) ||
  /[0-9a-f]{8}-[0-9a-f]{4}-/.test(text);

/** The campaign of an address, or null without one. Every other parameter is ignored. */
function campaignOf(query: URLSearchParams): Source | null {
  const tag = (query.get('utm_campaign') || query.get('utm_source') || '').trim().toLowerCase();
  if (!tag) return null;
  const name = tag.replace(/\s+/g, '-');
  return /^[a-z0-9][a-z0-9._+-]{0,63}$/.test(name) && !namesSomeone(name)
    ? { kind: 'campaign', name }
    : OTHER;
}

/** The host of a referrer, or null when there is none or it is not an address. */
export function referrerHost(referrer: string): string | null {
  try {
    const url = new URL(referrer);
    return /^(?:https?|android-app):$/.test(url.protocol)
      ? url.hostname.toLowerCase().replace(/\.$/, '') || null
      : null;
  } catch {
    return null;
  }
}

/** `host` is from {@link referrerHost}. */
export function sourceOf(host: string | null, query: URLSearchParams): Source {
  const campaign = campaignOf(query);
  if (campaign) return campaign;
  if (!host) return { kind: 'direct', name: '' };
  const name = host.replace(/^www\./, '');
  // An address in numbers or a name without a dot is a machine of somebody.
  const isSite = /^(?=.{3,100}$)[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z][a-z0-9-]*$/.test(name);
  return isSite && !namesSomeone(name) ? { kind: 'referrer', name } : OTHER;
}

/**
 * The first part of a path, with `/*` when there is more. Deeper parts can hold an
 * invitation, a reset token or a name, so they are never kept. Empty: not kept at all.
 */
export function landingPage(path: string): string {
  const [first = '', ...rest] = path.split('/').filter(Boolean);
  if (!first) return '/';
  const name = first.toLowerCase();
  if (!/^[a-z0-9][a-z0-9._~-]{0,39}$/.test(name) || namesSomeone(name)) return '';
  return `/${name}${rest.length > 0 ? '/*' : ''}`;
}

/** So that `/sign-up/` and `/sign-up` are one page. */
export const pagePath = (path: string): string => path.replace(/\/+$/, '') || '/';

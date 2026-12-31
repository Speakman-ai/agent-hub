/**
 * Where a self-running project's app is reached: the wire format of
 * `/api/projects/:projectId/production/domain` and the words web and mobile show.
 */

export const PRODUCTION_DOMAIN_STATES = [
  /** Its DNS record is not right yet. */
  'checking',
  /** DNS is right, and the certificate is on its way. */
  'issuing',
  'live',
  /** DNS was not right for a week. Not looked at any more. */
  'gave_up',
  /** It was live, and its DNS points elsewhere now. Not served any more. */
  'moved_away',
] as const;
export type ProductionDomainState = (typeof PRODUCTION_DOMAIN_STATES)[number];

export const DOMAIN_RECORD_TYPES = ['A', 'AAAA', 'CNAME', 'TXT', 'MX'] as const;
export type DomainRecordType = (typeof DOMAIN_RECORD_TYPES)[number];

export interface DnsRecordWire {
  type: DomainRecordType;
  name: string;
  value: string;
}

export interface DomainNameWire {
  hostname: string;
  /** Visitors of this name are sent on to the domain itself. Optional to set up. */
  redirects: boolean;
  ok: boolean;
  /** What was found instead of what is expected. */
  detail: string | null;
  /** All of these. */
  records: DnsRecordWire[];
  /** For a bare domain: one record in place of the others, at providers that offer it. */
  alternative: DnsRecordWire | null;
}

export interface ProductionDomainWire {
  hostname: string;
  state: ProductionDomainState;
  detail: string | null;
  checkedAt: number | null;
  names: DomainNameWire[];
  /** Records other parts of Agent Hub want on this domain. */
  otherRecords: Array<DnsRecordWire & { purpose: string; ok: boolean; detail: string | null }>;
}

export interface DomainRequestWire {
  action: 'set' | 'remove';
  hostname: string;
  askedBy: string;
  state: 'waiting' | 'done' | 'denied' | 'failed';
  detail: string | null;
  createdAt: number;
}

export interface ProductionDomainResponse {
  /** The built-in address. Null while this Hub has none for apps, or this project got none. */
  address: { url: string; redirectsTo: string | null } | null;
  /** Why the address may not work or cannot be given, for people. */
  problem: string | null;
  /** The live one first, then the one that is to replace it. */
  domains: ProductionDomainWire[];
  /** The last change an agent asked for. */
  request: DomainRequestWire | null;
  /** The caller may change it: a person with the Admin role. */
  canChange: boolean;
}

export const PRODUCTION_DOMAIN_POLL_MS = 15_000;

export const DOMAIN_COPY = {
  title: 'Web address',
  intro: 'Where people reach the production app.',
  builtIn: 'Built-in address',
  redirects: 'Redirects to',
  custom: 'Custom domain',
  customHint:
    'A domain you own, such as example.com or shop.example.com. Agent Hub does not buy domains or change DNS records: you create the records at your DNS provider.',
  input: 'Domain',
  placeholder: 'example.com',
  add: 'Add domain',
  change: 'Change domain',
  remove: 'Remove',
  retry: 'Try again',
  check: 'Check now',
  records: 'Create these DNS records at your DNS provider:',
  recordsLive: 'Keep these DNS records as long as you use the domain:',
  optional: 'Optional. Sends visitors on to',
  alternative: 'If your provider offers ALIAS, ANAME or CNAME flattening, use this instead:',
  otherRecords: 'More records for this domain:',
  recordOk: 'Found',
  recordMissing: 'Not found yet',
  readOnly: 'Only an Admin or Owner signed in to Agent Hub can change the domain.',
  loadFailed: 'The web address could not be loaded.',
  failed: 'Not changed:',
  loading: 'Loading…',
} as const;

export const DOMAIN_STATE_VIEW: Record<
  ProductionDomainState,
  { label: string; tone: 'ok' | 'busy' | 'error' }
> = {
  checking: { label: 'Waiting for DNS', tone: 'busy' },
  issuing: { label: 'Getting a certificate', tone: 'busy' },
  live: { label: 'Live', tone: 'ok' },
  gave_up: { label: 'Not set up', tone: 'error' },
  moved_away: { label: 'No longer points here', tone: 'error' },
};

/** It is neither served nor checked until someone adds it again. */
export const domainHasEnded = (state: ProductionDomainState): boolean =>
  state === 'gave_up' || state === 'moved_away';

/** What to say about the domain itself. Null when a hostname shown below it says the same. */
export function domainNote(domain: ProductionDomainWire): string | null {
  const shown = domainHasEnded(domain.state) ? [] : domain.names;
  return shown.some((n) => n.detail === domain.detail) ? null : domain.detail;
}

export const removeDomainConfirm = (hostname: string) => ({
  title: `Remove ${hostname}?`,
  message: 'The app stops answering there. The built-in address works again.',
  action: 'Remove domain',
});

/** The last request, while it says something the rest does not. */
export function domainRequestNote(request: DomainRequestWire | null): string | null {
  if (!request || request.state === 'done') return null;
  const what = `${request.action === 'set' ? 'use' : 'remove'} ${request.hostname}`;
  if (request.state === 'waiting') {
    return `${request.askedBy} asked to ${what}. It waits for a person to allow it in the inbox.`;
  }
  return `${request.askedBy} asked to ${what}. ${request.detail ?? 'It was not done.'}`;
}

/**
 * Custom domains of production apps.
 *
 * What other modules use:
 *   - {@link changeDomain}: use or remove one. Waits for a person when the project
 *     asks before domain changes and no person sent it.
 *   - {@link readProductionDomain}: address, domains and records, as clients show them
 *   - {@link publicUrlOf}: where the app answers now
 *   - `setDomainRecords` in `production-domains-store.ts`: more DNS records to show
 *     and check beside a domain's own
 *
 * A name is served, and gets a certificate, only after its DNS points at the edge.
 * That is the proof that whoever asked controls it. Once it points elsewhere for
 * {@link MOVED_AWAY_AFTER_MS} the name is given up for good, so that nobody who
 * registers it later finds the old app there.
 */
import { domainToASCII } from 'url';
import { parse } from 'tldts';
import {
  registerWaitingWork,
  reportUndelivered,
  requirePersonFor,
  settleWaitingWork,
} from '../always-ask.js';
import { CUSTOM_DOMAIN_CHANGE } from '../always-ask-kinds.js';
import type { ApprovalRequest } from '../approvals-store.js';
import { forgetProjectVisits } from '../project-acquisition-store.js';
import { getActiveOrgId, getOrgsDb } from '../orgs.js';
import type { Project } from '../types.js';
import {
  domainHasEnded,
  type DnsRecordWire,
  type DomainNameWire,
  type ProductionDomainResponse,
  type ProductionDomainWire,
} from '../../shared/utils/productionDomain.js';
import {
  certificateProblem,
  checkAddress,
  checkRecord,
  publicDns,
  type DnsLookup,
} from './production-dns-check.js';
import {
  edgeSetup,
  hubHostSharing,
  publicEdge,
  registeredDomain,
  type PublicEdge,
} from './production-edge-settings.js';
import {
  claimantOf,
  deleteDomain,
  deleteRequest,
  endRequest,
  addressLabelOrNull,
  getAddressLabel,
  getDomain,
  getRequest,
  insertDomain,
  insertRequest,
  latestRequest,
  listDomainRecords,
  listDomains,
  listDueDomains,
  patchDomain,
  patchDomainRecord,
  patchName,
  purgeProjectDomains,
  unclaimNames,
  type DomainRequest,
  type ProductionDomain,
  type ProjectKey,
} from './production-domains-store.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** A domain that does not work after this long is not looked at any more. */
export const GIVE_UP_AFTER_MS = 7 * DAY;
/** How long a live domain's DNS may be wrong before it is given up. */
export const MOVED_AWAY_AFTER_MS = 6 * HOUR;
const LIVE_CHECK_MS = HOUR;

/** Often at first, while someone is at their DNS provider. */
function nextCheck(since: number, now: number): number {
  const age = now - since;
  return now + (age < HOUR ? MINUTE : age < DAY ? 10 * MINUTE : HOUR);
}

/** `waiting.type` of a change a person has to allow. */
export const DOMAIN_CHANGE_WAITING_TYPE = 'custom_domain_change';

export type DomainAction = 'set' | 'remove';

export type DomainChangeResult =
  | { ok: true; waiting: boolean }
  | { ok: false; code: string; message: string };

const refuse = (code: string, message: string) => ({ ok: false, code, message }) as const;

const isWithin = (host: string, base: string): boolean =>
  host === base || host.endsWith(`.${base}`);

let changed: () => void = () => {};
/** Called when what the edge should serve may have changed. */
export function onProductionDomainChange(fn: () => void): void {
  changed = fn;
}

/** The hostname someone typed, as DNS writes it, or why it cannot be used. */
export function parseCustomDomain(
  input: string,
  edge: Pick<PublicEdge, 'appsBase'>,
): { hostname: string } | { ok: false; code: string; message: string } {
  const typed = input
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/$/, '')
    .replace(/\.$/, '');
  const hostname = domainToASCII(typed);
  const parsed = parse(hostname, { allowPrivateDomains: true });
  const labels = hostname.split('.');
  if (
    !hostname ||
    hostname.length > 253 ||
    parsed.isIp ||
    !(parsed.isIcann || parsed.isPrivate) ||
    !labels.every((l) => l.length <= 63 && /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(l))
  ) {
    return refuse(
      'invalid_domain',
      `"${typed.slice(0, 100)}" is not a domain. Write it like example.com or shop.example.com.`,
    );
  }
  if (!parsed.domain) {
    return refuse('invalid_domain', `${hostname} is where domains are registered, not a domain.`);
  }
  if (isWithin(hostname, edge.appsBase) || isWithin(edge.appsBase, hostname)) {
    return refuse(
      'reserved_domain',
      `Addresses under ${edge.appsBase} are given out by Agent Hub. Use a domain of your own.`,
    );
  }
  if (hubHostSharing(hostname)) {
    return refuse(
      'reserved_domain',
      `${registeredDomain(hostname)} is Agent Hub's own domain. An app there could share cookies with it. Use another domain.`,
    );
  }
  return { hostname };
}

/** The domain itself, and the `www` or bare name that goes with it. */
function namesFor(hostname: string): Array<{ hostname: string; redirects: boolean }> {
  const registered = registeredDomain(hostname);
  const other =
    hostname === registered
      ? `www.${hostname}`
      : hostname === `www.${registered}`
        ? registered
        : null;
  return [{ hostname, redirects: false }, ...(other ? [{ hostname: other, redirects: true }] : [])];
}

const sameProject = (a: ProjectKey, b: ProjectKey): boolean =>
  a.orgId === b.orgId && a.projectId === b.projectId;

function checkChange(
  key: ProjectKey,
  action: DomainAction,
  input: string,
): { hostname: string } | { ok: false; code: string; message: string } {
  if (action === 'remove') {
    const hostname = input.trim().toLowerCase();
    return listDomains(key).some((d) => d.hostname === hostname)
      ? { hostname }
      : refuse('no_such_domain', 'This project does not have that domain.');
  }
  const setup = edgeSetup();
  if (setup.state === 'invalid') return refuse('production_edge_not_set_up', setup.problem);
  const edge = publicEdge();
  if (!edge) {
    return refuse(
      'production_edge_not_set_up',
      'Public addresses for production apps are not set up on this Hub.',
    );
  }
  const parsed = parseCustomDomain(input, edge);
  if ('ok' in parsed) return parsed;
  const owner = claimantOf(parsed.hostname);
  if (owner && !sameProject(owner, key)) {
    return refuse('domain_taken', `${parsed.hostname} is used by another project on this Hub.`);
  }
  if (listDomains(key).some((d) => d.hostname === parsed.hostname && !domainHasEnded(d.state))) {
    return refuse('domain_already_set', `${parsed.hostname} is this project's domain already.`);
  }
  return parsed;
}

/** Make the change. The caller has a person's word for it. */
function applyChange(
  key: ProjectKey,
  action: DomainAction,
  input: string,
  now: number,
): { ok: true } | { ok: false; code: string; message: string } {
  const result = getOrgsDb()
    .transaction(() => {
      const checked = checkChange(key, action, input);
      if ('ok' in checked) return checked;
      const { hostname } = checked;
      const domains = listDomains(key);
      if (action === 'remove') {
        for (const d of domains) if (d.hostname === hostname) deleteDomain(d.id);
        return { ok: true } as const;
      }
      if (!addressLabelOrNull(key, now)) return refuse('production_address_missing', NO_ADDRESS);
      // A live one keeps serving until the new one does.
      for (const d of domains) if (d.state !== 'live') deleteDomain(d.id);
      const names = namesFor(hostname).filter((n) => {
        const owner = claimantOf(n.hostname);
        return !n.redirects || !owner || sameProject(owner, key);
      });
      insertDomain(key, names, now);
      return { ok: true } as const;
    })
    .immediate();
  if (result.ok) changed();
  return result;
}

const waitingFor = (id: string) => ({ type: DOMAIN_CHANGE_WAITING_TYPE, ref: id });

/**
 * Use `hostname` as the app's domain, or remove it. Sent by a person (`by.person`) it
 * is done at once, because that is the person's word the list asks for. Otherwise
 * {@link requirePersonFor} decides, and nothing changes until a person allows it.
 */
export function changeDomain(args: {
  project: Project;
  action: DomainAction;
  hostname: string;
  by: { person: true; userId: string | null } | { person: false; name: string };
  orgId?: string;
  now?: number;
}): DomainChangeResult {
  const { project, action, by, now = Date.now() } = args;
  const key = { orgId: args.orgId ?? getActiveOrgId(), projectId: project.id };
  const checked = checkChange(key, action, args.hostname);
  if ('ok' in checked) return checked;
  const { hostname } = checked;
  const open = latestRequest(key);
  const waiting = open?.state === 'waiting' ? open : null;

  if (by.person) {
    const done = applyChange(key, action, hostname, now);
    if (done.ok && waiting) {
      // Answered by doing it, or overtaken by something else.
      const same = waiting.action === action && waiting.hostname === hostname;
      if (same) endRequest(waiting.id, 'done', null, now);
      else endRequest(waiting.id, 'failed', 'A person changed the domain meanwhile.', now);
      settleWaitingWork(
        waitingFor(waiting.id),
        same && by.userId ? { allowedBy: by.userId } : 'withdrawn',
      );
    }
    return done.ok ? { ok: true, waiting: false } : done;
  }

  if (!project.autonomy?.enabled) {
    return refuse(
      'person_required',
      'Self-running is turned off for this project, so only a person signed in to Agent Hub can change its domain.',
    );
  }
  if (waiting) {
    return waiting.action === action && waiting.hostname === hostname
      ? { ok: true, waiting: true }
      : refuse(
          'domain_change_waiting',
          `Another change of the domain waits for a person: ${waiting.action === 'set' ? 'use' : 'remove'} ${waiting.hostname}.`,
        );
  }
  const live = listDomains(key).find((d) => d.state === 'live');
  // Stored first, because an answer can come as soon as the question is out.
  const id = insertRequest({ ...key, action, hostname, askedBy: by.name }, now);
  let required: boolean;
  try {
    ({ required } = requirePersonFor(project, CUSTOM_DOMAIN_CHANGE, {
      action: action === 'set' ? 'use the domain' : 'remove the domain',
      target: `${hostname} for ${project.name}`,
      evidence: [
        action === 'set'
          ? `Allowing this serves the production app of ${project.name} at ${hostname} once its DNS points there.`
          : `Allowing this stops serving the production app of ${project.name} at ${hostname}.`,
        live ? `Live now: ${live.hostname}.` : 'It has no custom domain that is live now.',
      ].join('\n'),
      askedBy: by.name,
      waiting: waitingFor(id),
      route: `#/project-settings${encodeURIComponent(`:${project.id}:domain`)}`,
      orgId: key.orgId,
    }));
  } catch (err) {
    deleteRequest(id);
    throw err;
  }
  if (required) return { ok: true, waiting: true };
  deleteRequest(id);
  const done = applyChange(key, action, hostname, now);
  return done.ok ? { ok: true, waiting: false } : done;
}

function refusedBecause(approval: ApprovalRequest): string {
  return approval.resolution === 'timeout'
    ? 'Nobody answered within 24 hours, so it was not done.'
    : approval.status === 'cancelled'
      ? 'The request was withdrawn.'
      : 'A person said no.';
}

const NOT_PASSED_ON =
  'Agent Hub could not pass on the answer, so the domain was not changed. Ask again if it is still wanted.';

/** Hear what people answer to domain changes. Call it once at boot. */
export function initDomainChangeApproval(): () => void {
  return registerWaitingWork(DOMAIN_CHANGE_WAITING_TYPE, {
    tell: (approval) => {
      const request = getRequest(approval.waiting!.ref);
      // Done by a person meanwhile, or its project is gone.
      if (request?.state !== 'waiting') return true;
      if (approval.status !== 'allowed') {
        endRequest(request.id, 'denied', refusedBecause(approval));
        return true;
      }
      // Together, so that an allowed change is made once and never without its end.
      const done = getOrgsDb().transaction(() => {
        const result = applyChange(request, request.action, request.hostname, Date.now());
        if (result.ok) endRequest(request.id, 'done', null);
        else endRequest(request.id, 'failed', result.message);
        return result;
      })();
      if (done.ok) return true;
      // Marked now and sent by the next sweep, which stays open for it.
      void reportUndelivered(approval, `The domain was not changed: ${done.message}`);
      return false;
    },
    end: (approval) => {
      const request = getRequest(approval.waiting!.ref);
      if (!request) return null;
      const how =
        approval.status === 'allowed'
          ? NOT_PASSED_ON
          : `${refusedBecause(approval)} The domain was not changed.`;
      if (endRequest(request.id, 'failed', how)) return how;
      // A second try after the notice failed.
      return request.state === 'failed' && request.detail === how ? how : null;
    },
  });
}

/**
 * Give a new project its address. Nothing for one created without the option. A
 * failure is made up for by the next `syncAddresses`.
 */
export function reserveAddress(project: Project): void {
  if (!project.autonomy) return;
  if (addressLabelOrNull({ orgId: getActiveOrgId(), projectId: project.id })) changed();
}

/** Everything of a deleted project, and what it asked. */
export function forgetProjectDomains(key: ProjectKey): void {
  const request = latestRequest(key);
  purgeProjectDomains(key);
  forgetProjectVisits(key);
  if (request?.state === 'waiting') settleWaitingWork(waitingFor(request.id), 'withdrawn');
  changed();
}

// Checking

export interface DomainCheckDeps {
  dns: DnsLookup;
  certificateProblem: (hostname: string, address: string) => Promise<string | null>;
}
const realDeps = (): DomainCheckDeps => ({ dns: publicDns(), certificateProblem });

const authorityOf = (directory: string): string | null =>
  directory.includes('letsencrypt.org') ? 'letsencrypt.org' : null;

const working = new Set<string>();

/** Look at one domain's DNS and certificate, and move it on. */
export async function checkDomain(id: string, deps = realDeps(), now = Date.now): Promise<void> {
  const setup = edgeSetup();
  if (setup.state !== 'ready' || working.has(id)) return;
  working.add(id);
  try {
    const before = getDomain(id);
    if (!before || domainHasEnded(before.state)) return;
    const { settings } = setup;
    const label = addressLabelOrNull(before);
    if (!label) return;
    const edge = {
      ...settings,
      target: `${label}.${settings.appsBase}`,
      authority: authorityOf(settings.acme.directory),
    };
    const verdicts = await Promise.all(
      before.names.map(async (n) => ({
        ...n,
        verdict: await checkAddress(deps.dns, n.hostname, edge),
      })),
    );
    const own = verdicts.find((v) => !v.redirects)!.verdict;
    // Only asked once the edge can have one.
    const noCertificate =
      own.ok && before.state !== 'checking'
        ? await deps.certificateProblem(before.hostname, settings.ipv4)
        : null;
    const others = await Promise.all(
      listDomainRecords(id).map(async (r) => ({ r, verdict: await checkRecord(deps.dns, r) })),
    );
    getOrgsDb().transaction(() => {
      const d = getDomain(id);
      // Removed meanwhile.
      if (!d) return;
      for (const { r, verdict } of others) {
        if (verdict.certain) patchDomainRecord(id, r, verdict);
      }
      for (const v of verdicts) {
        if (v.verdict.certain) patchName(id, v.hostname, v.verdict);
      }
      moveOn(d, own, noCertificate, now());
      const after = getDomain(id)!;
      // Someone may be at their DNS provider for the records of a domain that is live.
      if (after.state === 'live' && others.some((o) => !o.verdict.ok)) {
        const soon = now() + 10 * MINUTE;
        patchDomain(id, { nextCheckAt: Math.min(after.nextCheckAt, soon) });
      }
    })();
    changed();
  } finally {
    working.delete(id);
  }
}

function moveOn(
  d: ProductionDomain,
  own: { ok: boolean; certain: boolean; detail: string | null },
  noCertificate: string | null,
  now: number,
): void {
  const next = nextCheck(d.since, now);
  const end = (state: 'gave_up' | 'moved_away', detail: string) => {
    unclaimNames(d.id);
    patchDomain(d.id, { state, detail, checkedAt: now, liveSince: null });
  };
  if (d.state === 'live') {
    if (own.ok) {
      const detail = noCertificate && `Its certificate could not be confirmed: ${noCertificate}.`;
      patchDomain(d.id, {
        ...{ detail, wrongSince: null, checkedAt: now },
        nextCheckAt: now + (detail ? 10 * MINUTE : LIVE_CHECK_MS),
      });
      return;
    }
    const wrongSince = own.certain ? (d.wrongSince ?? now) : d.wrongSince;
    if (own.certain && now - wrongSince! >= MOVED_AWAY_AFTER_MS) {
      return end('moved_away', `It is not served any more. ${own.detail}`);
    }
    patchDomain(d.id, {
      ...{ detail: own.detail, wrongSince, checkedAt: now, nextCheckAt: now + 10 * MINUTE },
    });
    return;
  }
  if (own.ok && d.state === 'issuing' && !noCertificate) {
    for (const old of listDomains(d)) if (old.id !== d.id) deleteDomain(old.id);
    patchDomain(d.id, {
      ...{ state: 'live', detail: null, liveSince: now, wrongSince: null, checkedAt: now },
      nextCheckAt: now + LIVE_CHECK_MS,
    });
    return;
  }
  if (now - d.since >= GIVE_UP_AFTER_MS) {
    const why = own.ok ? `No certificate could be had: ${noCertificate}.` : own.detail;
    return end('gave_up', `Agent Hub stopped checking after 7 days. ${why ?? ''}`.trim());
  }
  if (own.ok) {
    patchDomain(d.id, {
      state: 'issuing',
      detail:
        now - d.since > HOUR && noCertificate
          ? `The certificate is not there yet: ${noCertificate}. The edge keeps trying.`
          : 'DNS is right. The certificate usually takes a minute.',
      checkedAt: now,
      nextCheckAt: next,
    });
    return;
  }
  patchDomain(d.id, {
    ...{ state: own.certain ? 'checking' : d.state, detail: own.detail },
    ...{ checkedAt: now, nextCheckAt: next },
  });
}

/** Check what is due. Never throws. */
export async function checkDueDomains(deps = realDeps(), now = Date.now): Promise<void> {
  await Promise.all(
    listDueDomains(now()).map((d) =>
      checkDomain(d.id, deps, now).catch((err: unknown) =>
        console.error(`[production-domains] checking ${d.hostname} failed:`, err),
      ),
    ),
  );
}

// Reading

/** Hostnames of a project the edge may serve now. */
export function servedNames(key: ProjectKey): {
  primary: string | null;
  domains: Array<{ hostname: string; redirectTo: string | null }>;
} {
  const all = listDomains(key);
  const live = all.find((d) => d.state === 'live') ?? null;
  const served = new Map<string, string | null>();
  for (const n of live?.names ?? []) {
    // The domain itself stays through a passing DNS mistake (`MOVED_AWAY_AFTER_MS`).
    if (!n.redirects) served.set(n.hostname, null);
    else if (n.ok) served.set(n.hostname, live!.hostname);
  }
  for (const d of all) {
    if (d.state === 'issuing' && !served.has(d.hostname)) served.set(d.hostname, null);
  }
  return {
    primary: live?.hostname ?? null,
    domains: [...served].map(([hostname, redirectTo]) => ({ hostname, redirectTo })),
  };
}

export const NO_ADDRESS =
  'This project has no web address yet. Agent Hub tries to give it one every minute.';

/** This Hub gives apps addresses, and this project got none. */
export const addressIsMissing = (key: ProjectKey): boolean =>
  publicEdge() !== null && getAddressLabel(key) === null;

/** Where people reach the app, or null while it has no address. */
export function publicUrlOf(projectId: string, orgId = getActiveOrgId()): string | null {
  const edge = publicEdge();
  const key = { orgId, projectId };
  const label = edge && getAddressLabel(key);
  if (!label) return null;
  return `https://${servedNames(key).primary ?? `${label}.${edge.appsBase}`}`;
}

/** Every hostname the app answers at now: the built-in one and those of its domains. */
export function hostnamesOf(key: ProjectKey): string[] {
  const edge = publicEdge();
  const label = edge && getAddressLabel(key);
  return label
    ? [`${label}.${edge.appsBase}`, ...servedNames(key).domains.map((d) => d.hostname)]
    : [];
}

function nameWire(
  n: ProductionDomain['names'][number],
  edge: PublicEdge,
  target: string,
): DomainNameWire {
  const record = (type: DnsRecordWire['type'], value: string) => ({
    ...{ type, name: n.hostname, value },
  });
  // A name that is registered itself can have no CNAME record.
  const bare = n.hostname === registeredDomain(n.hostname);
  return {
    hostname: n.hostname,
    redirects: n.redirects,
    ok: n.ok,
    detail: n.detail,
    records: bare
      ? [record('A', edge.ipv4), ...(edge.ipv6 ? [record('AAAA', edge.ipv6)] : [])]
      : [record('CNAME', target)],
    alternative: bare ? record('CNAME', target) : null,
  };
}

export function readProductionDomain(
  project: Project,
  edgeProblem: string | null,
  canChange: boolean,
  orgId = getActiveOrgId(),
): ProductionDomainResponse {
  const key = { orgId, projectId: project.id };
  const setup = edgeSetup();
  const edge = publicEdge();
  const request = latestRequest(key);
  const shown = {
    request: request && {
      action: request.action,
      hostname: request.hostname,
      askedBy: request.askedBy,
      state: request.state,
      detail: request.detail,
      createdAt: request.createdAt,
    },
    canChange,
  };
  if (!edge) {
    const problem =
      setup.state === 'invalid'
        ? setup.problem
        : 'Public addresses for production apps are not set up on this Hub.';
    return { address: null, problem, domains: [], ...shown };
  }
  const label = addressLabelOrNull(key);
  if (!label) return { address: null, problem: NO_ADDRESS, domains: [], ...shown };
  const target = `${label}.${edge.appsBase}`;
  const { primary } = servedNames(key);
  return {
    address: { url: `https://${target}`, redirectsTo: primary && `https://${primary}` },
    problem: edgeProblem,
    domains: listDomains(key).map(
      (d): ProductionDomainWire => ({
        hostname: d.hostname,
        state: d.state,
        detail: d.detail,
        checkedAt: d.checkedAt,
        names: d.names.map((n) => nameWire(n, edge, target)),
        otherRecords: listDomainRecords(d.id).map((r) => ({
          ...{ type: r.type, name: r.name, value: r.value },
          ...{ purpose: r.purpose, ok: r.ok, detail: r.detail },
        })),
      }),
    ),
    ...shown,
  };
}

export type { DomainRequest };

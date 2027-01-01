/**
 * Email of production apps. The Hub says what each app may do and records what
 * happened. The mail relay (`server/mail-relay`), a machine of its own, holds the
 * rules and sends; the Hub has no access to the mail service.
 *
 * What other modules use:
 *   - {@link submitAnnouncement}: put an announcement of an app up for approval. It is
 *     sent once a person allowed it
 *   - {@link appMailFigures}: mails, bounces, complaints and stops, for reports
 *   - {@link ensureMailSender}, {@link withMailPlaceholders} and
 *     {@link withMailCredentials}: how an app gets its access
 *   - {@link removeProductionEmail}: a project was deleted
 *
 * An app gets `MAIL_API_URL` and `MAIL_API_TOKEN`. As with `DATABASE_URL` a build has
 * placeholders in their place, and the real ones are put in when a production host
 * takes the start job, so they are in no secret store and no stored plan. What apps do
 * with them is in `docs/deployment/production-mail.md`.
 */
import { createHash, randomBytes, randomUUID } from 'crypto';
import {
  asksPersonFor,
  registerWaitingWork,
  reportUndelivered,
  requirePersonFor,
  settleWaitingWork,
} from '../always-ask.js';
import { APP_ANNOUNCEMENT } from '../always-ask-kinds.js';
import type { ApprovalRequest } from '../approvals-store.js';
import { runInOrg } from '../org-context.js';
import { openOrgDatabases } from '../org-databases.js';
import {
  AnnouncementSchema,
  MAX_BOUNCE_RATE,
  MAX_COMPLAINT_RATE,
  MAX_OPEN_ANNOUNCEMENTS,
  RATE_WINDOW_MS,
  parseMail,
} from '../mail-relay/mail-rules.js';
import {
  announcementIsOpen,
  type RelayAccount,
  type RelayConfig,
  type RelayReport,
} from '../mail-relay/mail-wire.js';
import { getActiveOrgId, getOrgsDb } from '../orgs.js';
import { secondaryHubReason } from '../second-hub.js';
import type { Project } from '../types.js';
import { domainHasEnded } from '../../shared/utils/productionDomain.js';
import {
  maskAddress,
  type ProductionEmailResponse,
  type ProductionEmailState,
} from '../../shared/utils/productionEmail.js';
import type { ProductionAppPlan } from './production-app-plan.js';
import {
  addressLabelOrNull,
  getAddressLabel,
  listDomainRecords,
  listDomains,
  setDomainRecords,
  type ProductionDomain,
  type ProjectKey,
} from './production-domains-store.js';
import { PRODUCTION_EMAIL_EVENT } from './production-email-event.js';
import { mailSetup, publicMail } from './production-email-settings.js';
import {
  ALLOWED_BY_SETTING,
  allowAnnouncement,
  askAnnouncementAgain,
  countMessages,
  countRatesFrom,
  getAnnouncement,
  getMailState,
  getSender,
  insertAnnouncement,
  listAnnouncements,
  listMessages,
  listOpenAnnouncements,
  listSenders,
  listSinkMessages,
  markAnnouncementAsked,
  moveAnnouncement,
  noteAnnouncementTold,
  noteRelayAnnouncement,
  purgeProjectMail,
  saveMessage,
  saveNotice,
  saveSender,
  saveSenderDomain,
  saveSenderReport,
  senderToken,
  setMailState,
  type Announcement,
  type MailSender,
} from './production-email-store.js';

export const MAIL_API_URL = 'MAIL_API_URL';
export const MAIL_API_TOKEN = 'MAIL_API_TOKEN';
/** `.invalid` never resolves, so a build that tries to send fails at once. */
export const MAIL_URL_PLACEHOLDER = 'http://mail.invalid:8025';
export const MAIL_TOKEN_PLACEHOLDER = 'mail-token-placeholder-of-a-build';

/** For whoever plans or writes an app that sends mail. */
export const MAIL_RULE = `The app sends mail only through Agent Hub's relay, with the variables \`${MAIL_API_URL}\` and \`${MAIL_API_TOKEN}\`. The compose file passes both on (\`${MAIL_API_URL}: \${${MAIL_API_URL}:-}\`), and they are not listed under \`secrets\`. Each request has \`Authorization: Bearer <${MAIL_API_TOKEN}>\` and a JSON body. \`POST /v1/messages\` with \`to\`, \`subject\` and \`text\` or \`html\` sends one transactional mail to one recipient. News to many people is an announcement: people who agreed are added with \`POST /v1/subscribers\` (\`email\`, \`consentedAt\`), and \`POST /v1/announcements\` (\`subject\`, \`text\`) goes to that list after a person allowed it. No other mail service and no SMTP. Without the two variables the app starts all the same and sends nothing.`;

/** `source` of the sender records on a custom domain. */
export const MAIL_RECORDS = 'mail';
export const ANNOUNCEMENT_WAITING_TYPE = 'app_announcement';

const SECOND = 1000;
const HOLD_MS = 25 * SECOND;
const LOOK_EVERY_MS = 2 * SECOND;
/** An answer to the relay is not under way any longer than this. */
const TOLD_SETTLES_MS = 2 * 60 * SECOND;
export const RELAY_SILENCE_MS = 5 * 60 * SECOND;

const newMailToken = (): string => `ahmail_${randomBytes(32).toString('base64url')}`;
const relayKey = ({ orgId, projectId }: ProjectKey): string => `${orgId}/${projectId}`;

const waiting = new Set<() => void>();
/** Something the relay should hear about now. */
export function mailChanged(): void {
  for (const wake of [...waiting]) wake();
}

// How an app gets its access

/** Let a project's app send mail. Does nothing for other projects or without a relay. */
export function ensureMailSender(
  project: Project,
  orgId = getActiveOrgId(),
  now = Date.now(),
): void {
  if (!project.autonomy || mailSetup().state !== 'ready') return;
  const key = { orgId, projectId: project.id };
  const name = project.name || project.id;
  if (getSender(key)?.name === name) return;
  // Without one the relay is not told of the app, and the app is built all the same.
  addressLabelOrNull(key, now);
  saveSender(key, name, newMailToken(), now);
  mailChanged();
}

/** The variables of a production build. One somebody set as a secret of production stays. */
export function withMailPlaceholders(
  key: ProjectKey,
  env: Readonly<Record<string, string>>,
): Record<string, string> {
  return getSender(key)
    ? {
        [MAIL_API_URL]: MAIL_URL_PLACEHOLDER,
        [MAIL_API_TOKEN]: MAIL_TOKEN_PLACEHOLDER,
        ...env,
      }
    : { ...env };
}

/**
 * The plan with the app's own access in it. Only for the production host that takes the
 * start job. An app starts without mail when there is no relay: it can still serve.
 */
export function withMailCredentials(key: ProjectKey, plan: ProductionAppPlan): ProductionAppPlan {
  const setup = mailSetup();
  const token = setup.state === 'ready' ? senderToken(key) : null;
  if (setup.state !== 'ready' || !token) return plan;
  return {
    ...plan,
    services: plan.services.map((s) => ({
      ...s,
      env: Object.fromEntries(
        Object.entries(s.env).map(([name, value]) => [
          name,
          value
            .replaceAll(MAIL_URL_PLACEHOLDER, () => setup.settings.url)
            .replaceAll(MAIL_TOKEN_PLACEHOLDER, () => token),
        ]),
      ),
    })),
  };
}

/** What must be masked in anything the app prints. */
export function mailSecretsToMask(key: ProjectKey): string[] {
  const token = senderToken(key);
  return token ? [token] : [];
}

// Whether an announcement may still go out

/**
 * Answers for announcements a module handed in as allowed already. Both are called in the
 * organization of the project. Throwing means that nobody can tell, and then it stays here.
 */
export interface AnnouncementAuthority {
  /** Why the word it was handed in with does not count any more, or null. */
  lapsed: (a: Announcement, project: Project) => string | null;
  /** It ended unsent because of that, and the module goes on from there. */
  takenBack: (a: Announcement, project: Project) => void;
}
const authorities = new Map<string, AnnouncementAuthority>();
export function registerAnnouncementAuthority(
  name: string,
  authority: AnnouncementAuthority,
): () => void {
  authorities.set(name, authority);
  return () => {
    if (authorities.get(name) === authority) authorities.delete(name);
  };
}

/** The relay serves every organization, and what allowed an announcement is in its own. */
function inOrgOf<T>({ orgId }: ProjectKey, fn: () => T): T {
  if (getActiveOrgId() === orgId) return fn();
  const handle = openOrgDatabases().find((o) => o.orgId === orgId)?.handle;
  if (!handle) throw new Error(`the database of organization ${orgId} cannot be read`);
  return runInOrg({ orgId, handle }, fn);
}

const authorityOf = (a: Announcement): AnnouncementAuthority => {
  const authority = authorities.get(a.authority!);
  if (!authority) throw new Error(`nothing answers for announcements of "${a.authority}"`);
  return authority;
};

function lapsedBecause(a: Announcement, project: Project): string | null {
  if (a.authority) return inOrgOf(a, () => authorityOf(a).lapsed(a, project));
  // What a person answered here stands. They can stop it only until the relay has it.
  if (a.allowedBy !== ALLOWED_BY_SETTING) return null;
  if (!project.autonomy?.enabled) return 'The self-running option was turned off.';
  if (a.allowedFor !== project.autonomy.ownerUserId) return 'Someone else took over the project.';
  return asksPersonFor(project, APP_ANNOUNCEMENT)
    ? 'Announcements of this app are asked about again.'
    : null;
}

/**
 * Whether the word an announcement goes out on still counts, read anew from where it is
 * kept. If not, it is taken back: one of another module ends here and its module asks
 * again, any other waits for a person. Only one the relay was told about already stays as
 * it is, because it may be on its way. Even then the relay is not told again.
 */
function mayGoOut(a: Announcement, project: Project): boolean {
  const why = lapsedBecause(a, project);
  if (!why) return true;
  if (a.toldAt !== null) return false;
  console.log(`[production-email] announcement ${a.id} is held back: ${why}`);
  if (!a.authority) askAnnouncementAgain(a.id, why);
  else {
    const authority = authorityOf(a);
    inOrgOf(a, () => authority.takenBack(a, project));
    moveAnnouncement(a.id, ['submitted', 'waiting', 'allowed'], 'denied', why);
  }
  mailChanged();
  return false;
}

/** For the module that handed it in, so that it need not wait for the relay to ask again. */
export function recheckAnnouncement(id: string, project: Project): void {
  const a = getAnnouncement(id);
  if (a?.allowedBy && ['submitted', 'waiting', 'allowed'].includes(a.state)) mayGoOut(a, project);
}

/**
 * The allowed announcements the relay may be told to send, checked right before it is told.
 * This is the last place where the Hub can hold one: the relay keeps what it heard on its
 * own disk and sends it also while the Hub is away.
 */
function announcementsToRelease(projectIn: RelayReportDeps['projectIn']): Set<string> {
  const free = new Set<string>();
  for (const a of listOpenAnnouncements()) {
    if (a.state !== 'allowed' || !a.relayOpen) continue;
    try {
      const project = projectIn(a.orgId, a.projectId);
      if (!project) continue;
      if (!project.autonomy) moveAnnouncement(a.id, ['allowed'], 'failed', NOT_SET_UP.message);
      else if (mayGoOut(a, project)) free.add(a.id);
    } catch (err) {
      console.error(`[production-email] announcement ${a.id} stays here:`, err);
    }
  }
  return free;
}

// What the relay is told

/** The custom domain mail is sent from: the live one, or the one that is being set up. */
const senderDomain = (key: ProjectKey): ProductionDomain | null =>
  listDomains(key).find((d) => !domainHasEnded(d.state)) ?? null;

const mailRecords = (domainId: string) =>
  listDomainRecords(domainId).filter((r) => r.source === MAIL_RECORDS);

/** What a domain lacks before mail may come from it, by name. */
function domainMissing(d: ProductionDomain): string[] {
  const records = mailRecords(d.id);
  return [
    ...(d.state === 'live' ? [] : [`${d.hostname} is not live yet`]),
    ...(records.length ? [] : ['the DNS records, which Agent Hub is preparing']),
    ...records.filter((r) => !r.ok).map((r) => `${r.type} record ${r.name}`),
  ];
}

function relayConfig(released: ReadonlySet<string>): RelayConfig | null {
  const setup = mailSetup();
  if (setup.state !== 'ready') return null;
  const { appsBase, limits } = setup.settings;
  const open = listOpenAnnouncements();
  return {
    appsBase,
    limits,
    apps: listSenders().flatMap((s) => {
      const label = getAddressLabel(s);
      if (!label) return [];
      const domain = senderDomain(s);
      const own = open.filter((a) => a.orgId === s.orgId && a.projectId === s.projectId);
      return {
        ...{ key: relayKey(s), tokenHash: s.tokenHash, name: s.name, label },
        domain: domain && { hostname: domain.hostname, missing: domainMissing(domain) },
        countFrom: s.countFrom,
        decisions: own.flatMap((a) =>
          a.relayOpen &&
          !['submitted', 'waiting'].includes(a.state) &&
          (a.state !== 'allowed' || released.has(a.id))
            ? { id: a.id, allowed: a.state === 'allowed' || a.state === 'sending' }
            : [],
        ),
        submitted: own.flatMap((a) =>
          a.state === 'submitted' ? { id: a.id, subject: a.subject, text: a.text } : [],
        ),
      };
    }),
  };
}

export interface RelayConfigVersion {
  version: string;
  body: string;
  /** Announcements it lets go. */
  releases: string[];
}

export function currentRelayConfig(
  projectIn: RelayReportDeps['projectIn'],
): RelayConfigVersion | null {
  if (mailSetup().state !== 'ready') return null;
  const released = announcementsToRelease(projectIn);
  const config = relayConfig(released);
  if (!config) return null;
  const body = JSON.stringify(config);
  const version = createHash('sha256').update(body).digest('hex').slice(0, 32);
  return { version, body, releases: [...released] };
}

/** Answer the relay, which has `loaded`. Null when there is still nothing new. */
export async function nextRelayConfig(
  loaded: string | null,
  opts: RelayReportDeps & { signal?: AbortSignal; holdMs?: number },
): Promise<RelayConfigVersion | null> {
  setMailState('last_seen_at', String(Date.now()));
  const deadline = performance.now() + (opts.holdMs ?? HOLD_MS);
  for (;;) {
    const next = currentRelayConfig(opts.projectIn);
    if (next && next.version !== loaded) {
      for (const id of next.releases) noteAnnouncementTold(id, Date.now());
      return next;
    }
    const left = deadline - performance.now();
    if (left <= 0 || opts.signal?.aborted) return null;
    await new Promise<void>((resolve) => {
      const go = () => {
        clearTimeout(timer);
        waiting.delete(go);
        opts.signal?.removeEventListener('abort', go);
        resolve();
      };
      const timer = setTimeout(go, Math.min(left, LOOK_EVERY_MS));
      waiting.add(go);
      opts.signal?.addEventListener('abort', go);
    });
  }
}

// What the relay says

export interface RelayReportDeps {
  /** A project of an organization, which need not be the active one. */
  projectIn: (orgId: string, projectId: string) => Project | null;
}

const percent = (rate: number): string => `${Number((rate * 100).toFixed(2))}%`;

export function recordRelayReport(
  report: RelayReport,
  deps: RelayReportDeps,
  now = Date.now(),
): void {
  const senders = new Map(listSenders().map((s) => [relayKey(s), s]));
  getOrgsDb().transaction(() => {
    setMailState('last_seen_at', String(now));
    setMailState('account', report.account && JSON.stringify(report.account));
    setMailState('problem', report.problem);
    for (const app of report.apps) {
      const s = senders.get(app.key);
      if (s) recordApp(s, app, now);
    }
    for (const s of senders.values()) {
      recordDomain(
        s,
        report.domains.find((d) => d.key === relayKey(s)),
      );
    }
    for (const m of report.messages) {
      const s = senders.get(m.key);
      if (s) saveMessage(s, m);
    }
    for (const a of report.announcements) {
      const s = senders.get(a.key);
      if (s) recordAnnouncement(s, a, now);
    }
    // It ran on another disk before, and lost what it held.
    const held = new Set(report.announcements.map((a) => a.id));
    for (const a of listOpenAnnouncements()) {
      if (!a.relayOpen || held.has(a.id)) continue;
      noteRelayAnnouncement(a.id, { recipients: a.recipients ?? 0, sent: a.sent, open: false });
      endAnnouncement(a, 'failed', 'The mail relay lost it. Send it again if it is still wanted.');
    }
  })();
  for (const a of listOpenAnnouncements()) {
    if (a.state !== 'waiting' || a.asked) continue;
    try {
      askForAnnouncement(a, deps.projectIn(a.orgId, a.projectId), now);
    } catch (err) {
      // Asked again with the next report. It waits meanwhile.
      console.error(`[production-email] asking about announcement ${a.id} failed:`, err);
    }
  }
}

function recordApp(s: MailSender, app: RelayReport['apps'][number], now: number): void {
  // One from before a person allowed announcements again says nothing any more.
  const stop = app.stop && app.stop.at >= s.countFrom ? app.stop : null;
  saveSenderReport(s, { ...app, stop });
  const notice = (key: string, title: string, body: string) =>
    saveNotice(
      {
        sourceKey: `${PRODUCTION_EMAIL_EVENT}:${relayKey(s)}:${key}`,
        ...{ orgId: s.orgId, projectId: s.projectId, title, body },
      },
      now,
    );
  if (app.limitHitDay) {
    notice(
      `limit:${app.limitHitDay}`,
      `${s.name}: the daily mail limit is reached`,
      `The app reached its limit of sign-in and other personal mails on ${app.limitHitDay} (UTC). More are refused until the next day.`,
    );
  }
  if (stop) {
    notice(
      `stop:${stop.at}`,
      `${s.name}: announcements are stopped`,
      stop.reason === 'complaints'
        ? `${percent(stop.rate)} of the recipients marked the mail as spam, above the limit of ${percent(MAX_COMPLAINT_RATE)}. Sign-in mail goes on. Allow announcements again on the Email page once the cause is found.`
        : `${percent(stop.rate)} of the mails went to addresses that do not exist, above the limit of ${percent(MAX_BOUNCE_RATE)}. Sign-in mail goes on. Allow announcements again on the Email page once the cause is found.`,
    );
  }
}

/** Put the sender records beside the domain's own, where they are looked up with them. */
function recordDomain(s: MailSender, d: RelayReport['domains'][number] | undefined): void {
  const domain = senderDomain(s);
  const own = d && domain?.hostname === d.hostname ? d : null;
  saveSenderDomain(s, own);
  if (!own || !domain) return;
  const text = (records: ReadonlyArray<{ type: string; name: string; value: string }>) =>
    records.map((r) => `${r.type} ${r.name} ${r.value}`).join('\n');
  // Setting them has DNS looked up at once, so only when they are others.
  if (text(mailRecords(domain.id)) !== text(own.records)) {
    setDomainRecords(domain.id, MAIL_RECORDS, own.records);
  }
}

const waitingFor = (id: string) => ({ type: ANNOUNCEMENT_WAITING_TYPE, ref: id });

function endAnnouncement(a: Announcement, state: 'stopped' | 'failed', detail: string): void {
  if (!moveAnnouncement(a.id, ['submitted', 'waiting', 'allowed', 'sending'], state, detail)) {
    return;
  }
  if (a.state === 'waiting') settleWaitingWork(waitingFor(a.id), 'withdrawn');
}

function recordAnnouncement(
  s: MailSender,
  r: RelayReport['announcements'][number],
  now: number,
): void {
  const open = announcementIsOpen(r.state);
  let a = getAnnouncement(r.id);
  if (a && relayKey(a) !== r.key) return;
  if (!a) {
    insertAnnouncement({
      ...{ id: r.id, orgId: s.orgId, projectId: s.projectId, askedBy: 'the app' },
      ...{ subject: r.subject, text: r.text, recipients: r.recipients },
      ...{ state: 'waiting', relayOpen: open, createdAt: r.createdAt },
    });
    a = getAnnouncement(r.id)!;
  }
  noteRelayAnnouncement(r.id, { recipients: r.recipients, sent: r.sent, open });
  switch (r.state) {
    case 'waiting':
      moveAnnouncement(r.id, ['submitted'], 'waiting', a.detail);
      if (a.toldAt !== null && now - a.toldAt > TOLD_SETTLES_MS) noteAnnouncementTold(r.id, null);
      return;
    case 'sending':
      moveAnnouncement(r.id, ['allowed'], 'sending');
      return;
    case 'sent':
      moveAnnouncement(r.id, ['allowed', 'sending'], 'sent', null, now);
      return;
    case 'stopped':
      return endAnnouncement(a, 'stopped', 'Announcements of this app were stopped.');
    case 'no_subscribers':
      return endAnnouncement(a, 'failed', 'Nobody agreed to get announcements yet.');
  }
}

// Announcements and the person who has to allow them

function askForAnnouncement(a: Announcement, project: Project | null, now: number): void {
  if (a.allowedBy) {
    // Its app can have lost the right to send since.
    if (!project?.autonomy || !getSender(a)) {
      moveAnnouncement(a.id, ['waiting'], 'failed', NOT_SET_UP.message, now);
    } else if (mayGoOut(a, project)) {
      moveAnnouncement(a.id, ['waiting'], 'allowed', null, now);
    } else {
      // Taken back. Asked about here unless another module does that.
      const held = getAnnouncement(a.id);
      if (held?.state === 'waiting' && !held.allowedBy) askForAnnouncement(held, project, now);
      return;
    }
    markAnnouncementAsked(a.id);
    mailChanged();
    return;
  }
  // Turned off, nobody is asked. It waits on the Email page, where a person can send it.
  if (!project?.autonomy?.enabled) return;
  const people = `${a.recipients} ${a.recipients === 1 ? 'person' : 'people'}`;
  const { required } = requirePersonFor(project, APP_ANNOUNCEMENT, {
    target: `"${a.subject}" to ${people} for ${project.name}`,
    evidence: [
      ...(a.detail ? [`It was allowed before and not sent. ${a.detail}`] : []),
      `Allowing this mails ${people} who agreed to news from the app. This is all of it, with an unsubscribe link below:`,
      `Subject: ${a.subject}`,
      a.text,
    ].join('\n\n'),
    askedBy: a.askedBy.slice(0, 100),
    waiting: waitingFor(a.id),
    route: `#/project-settings${encodeURIComponent(`:${project.id}:email`)}`,
    orgId: a.orgId,
  });
  markAnnouncementAsked(a.id);
  // The owner took this kind off the list, which is their word for all of them.
  const { ownerUserId } = project.autonomy;
  if (!required && allowAnnouncement(a.id, ALLOWED_BY_SETTING, ownerUserId)) mailChanged();
}

export type MailResult<T = object> =
  | ({ ok: true } & T)
  | { ok: false; code: string; message: string };
const refuse = (code: string, message: string) => ({ ok: false, code, message }) as const;

const NOT_SET_UP = refuse(
  'production_mail_not_set_up',
  'This app cannot send mail: email for production apps is not set up on this Hub, or the app was not built since.',
);

/**
 * Put an announcement up for approval. The relay fixes who gets it, a person is asked,
 * and it is sent once they allow it. {@link readAnnouncement} says how it went.
 */
export function submitAnnouncement(args: {
  project: Project;
  subject: string;
  text: string;
  /** Who wrote it, for the person who has to judge it. */
  askedBy: string;
  /**
   * Who allowed exactly this text already, when a person answered elsewhere or its kind is
   * off the always-ask list. The Hub's own code only: an app cannot say so. `authority`
   * names who is asked whether that still counts ({@link registerAnnouncementAuthority}),
   * and is needed for anything but a person's own answer.
   */
  allowedBy?: string;
  allowedFor?: string | null;
  authority?: string;
  orgId?: string;
  now?: number;
}): MailResult<{ id: string }> {
  const { project, askedBy, orgId = getActiveOrgId(), now = Date.now() } = args;
  const key = { orgId, projectId: project.id };
  const sender = project.autonomy ? getSender(key) : null;
  if (!sender || mailSetup().state !== 'ready') return NOT_SET_UP;
  const parsed = parseMail(AnnouncementSchema, { subject: args.subject, text: args.text });
  if (!parsed.ok) return refuse('invalid_announcement', String(parsed.answer.body!.error));
  if (sender.stopAt !== null) {
    return refuse(
      'announcements_stopped',
      'Announcements of this app are stopped. A person has to allow them again on the Email page.',
    );
  }
  const open = listOpenAnnouncements().filter((a) => relayKey(a) === relayKey(key));
  if (open.length >= MAX_OPEN_ANNOUNCEMENTS) {
    return refuse(
      'too_many_announcements',
      `${MAX_OPEN_ANNOUNCEMENTS} announcements of this app wait or are being sent already.`,
    );
  }
  const id = randomUUID();
  insertAnnouncement({
    ...{ ...key, id, ...parsed.value, recipients: null, askedBy },
    ...{ state: 'submitted', relayOpen: false, createdAt: now },
    ...{ allowedBy: args.allowedBy ?? null, allowedFor: args.allowedFor ?? null },
    authority: args.authority ?? null,
  });
  mailChanged();
  return { ok: true, id };
}

export const readAnnouncement = (
  id: string,
): Pick<Announcement, 'state' | 'detail' | 'recipients' | 'sent'> | null => {
  const a = getAnnouncement(id);
  return a && { state: a.state, detail: a.detail, recipients: a.recipients, sent: a.sent };
};

/** A person's own answer on the Email page. */
export function answerAnnouncement(args: {
  key: ProjectKey;
  id: string;
  allow: boolean;
  userId: string | null;
}): MailResult {
  const { key, id, allow, userId } = args;
  const a = getAnnouncement(id);
  if (!a || relayKey(a) !== relayKey(key)) {
    return refuse('no_such_announcement', 'This app has no such announcement.');
  }
  const answered = allow
    ? allowAnnouncement(id, userId ?? 'local', null)
    : moveAnnouncement(id, ['waiting'], 'denied', SAID_NO);
  if (!answered) {
    return refuse('announcement_not_waiting', 'This announcement does not wait for an answer.');
  }
  settleWaitingWork(waitingFor(id), allow && userId ? { allowedBy: userId } : 'withdrawn');
  mailChanged();
  return { ok: true };
}

/** A person found the cause of a stop. Rates are counted from now on. */
export function allowAnnouncementsAgain(key: ProjectKey, now = Date.now()): MailResult {
  if (getSender(key)?.stopAt == null) {
    return refuse('announcements_not_stopped', 'Announcements of this app are not stopped.');
  }
  countRatesFrom(key, now);
  mailChanged();
  return { ok: true };
}

const SAID_NO = 'A person said no.';
const NOT_PASSED_ON = 'Agent Hub could not pass on the answer, so the announcement was not sent.';

function refusedBecause(approval: ApprovalRequest): string {
  return approval.resolution === 'timeout'
    ? 'Nobody answered within 24 hours, so it was not sent.'
    : approval.status === 'cancelled'
      ? 'The request was withdrawn.'
      : SAID_NO;
}

/** Hear what people answer to announcements. Call it once at boot. */
export function initAnnouncementApproval(): () => void {
  return registerWaitingWork(ANNOUNCEMENT_WAITING_TYPE, {
    tell: (approval) => {
      const { ref } = approval.waiting!;
      const allowed = approval.status === 'allowed';
      const a = getAnnouncement(ref);
      // Answered on the Email page meanwhile, or its project is gone.
      if (a?.state !== 'waiting') return true;
      if (allowed && getSender(a) === null) {
        moveAnnouncement(ref, ['waiting'], 'failed', NOT_SET_UP.message);
        void reportUndelivered(approval, `The announcement was not sent: ${NOT_SET_UP.message}`);
        return false;
      }
      if (allowed) allowAnnouncement(ref, approval.resolvedBy ?? approval.userId ?? 'owner', null);
      else moveAnnouncement(ref, ['waiting'], 'denied', refusedBecause(approval));
      mailChanged();
      return true;
    },
    end: (approval) => {
      const { ref } = approval.waiting!;
      const how =
        approval.status === 'allowed'
          ? NOT_PASSED_ON
          : `${refusedBecause(approval)} The announcement was not sent.`;
      if (moveAnnouncement(ref, ['waiting'], 'failed', how)) {
        mailChanged();
        return how;
      }
      // A second try after the notice failed.
      const a = getAnnouncement(ref);
      return a?.state === 'failed' && a.detail === how ? how : null;
    },
  });
}

/** The app of a deleted project cannot send any more, and nothing of it is kept. */
export function removeProductionEmail(projectId: string, orgId = getActiveOrgId()): void {
  const key = { orgId, projectId };
  const open = listOpenAnnouncements().filter((a) => relayKey(a) === relayKey(key));
  purgeProjectMail(key);
  for (const a of open) settleWaitingWork(waitingFor(a.id), 'withdrawn');
  mailChanged();
}

// Reading

const TAKEN = new Set(['sent', 'delivered', 'bounced', 'undelivered', 'complained']);

export interface AppMailFigures {
  transactional: { sent: number; refused: number };
  announcement: { sent: number };
  /** Addresses that do not exist, and people who marked a mail as spam. */
  bounces: number;
  complaints: number;
  /** Announcements are stopped now. */
  stop: { reason: 'complaints' | 'bounces'; at: number } | null;
}

/** What an app sent in [from, to). Null for an app that cannot send. */
export function appMailFigures(
  projectId: string,
  from: number,
  to: number,
  orgId = getActiveOrgId(),
): AppMailFigures | null {
  const key = { orgId, projectId };
  const sender = getSender(key);
  if (!sender) return null;
  const counts = countMessages(key, from, to);
  const sum = (fits: (c: (typeof counts)[number]) => boolean): number =>
    counts.filter(fits).reduce((n, c) => n + c.count, 0);
  return {
    transactional: {
      sent: sum((c) => c.kind === 'transactional' && TAKEN.has(c.state)),
      refused: sum((c) => c.kind === 'transactional' && c.state === 'refused'),
    },
    announcement: { sent: sum((c) => c.kind === 'announcement' && TAKEN.has(c.state)) },
    bounces: sum((c) => c.state === 'bounced'),
    complaints: sum((c) => c.state === 'complained'),
    stop: sender.stopReason && { reason: sender.stopReason, at: sender.stopAt! },
  };
}

/** Whether an app can send, and what the operator or the owner has to do when not. */
export function mailStatus(
  key: ProjectKey,
  now = Date.now(),
): { state: ProductionEmailState; detail: string | null } {
  const setup = mailSetup();
  if (setup.state === 'invalid') return { state: 'trouble', detail: setup.problem };
  if (!publicMail()) {
    return { state: 'not_set_up', detail: 'Email for production apps is not set up on this Hub.' };
  }
  const sender = getSender(key);
  if (!sender) {
    return { state: 'no_app', detail: 'The app can send mail from its next build on.' };
  }
  const trouble = (detail: string) => ({ state: 'trouble', detail }) as const;
  // A second Hub shows what the relay last told the live one.
  const seen = Number(getMailState('last_seen_at') ?? 0);
  if (!secondaryHubReason()) {
    if (!seen) return trouble('The mail relay has not been in contact with the Hub yet.');
    if (now - seen >= RELAY_SILENCE_MS) {
      return trouble(
        'The mail relay is not in contact with the Hub. It may still send, and announcements wait.',
      );
    }
  }
  const problem = getMailState('problem');
  if (problem) return trouble(problem);
  const account = JSON.parse(getMailState('account') ?? 'null') as RelayAccount | null;
  if (!account) return trouble('The mail relay has not asked the mail service yet.');
  if (!account.sending) {
    return trouble(
      'Amazon SES paused sending for the whole account. The operator of the Hub has to answer AWS.',
    );
  }
  if (!account.baseVerified) {
    return trouble(
      'The domain apps send from is not verified at Amazon SES. The operator of the Hub has to check its DNS records.',
    );
  }
  if (!account.productionAccess) {
    return {
      state: 'limited',
      detail:
        'Amazon SES is in its sandbox and sends only to addresses verified there. The operator of the Hub has to request production access from AWS once.',
    };
  }
  if (sender.stopReason) {
    return {
      state: 'stopped',
      detail:
        sender.stopReason === 'complaints'
          ? 'Too many people marked the mail as spam. Sign-in mail goes on.'
          : 'Too many mails went to addresses that do not exist. Sign-in mail goes on.',
    };
  }
  return { state: 'ready', detail: null };
}

const SHOWN_ANNOUNCEMENTS = 10;
const SHOWN_MESSAGES = 20;
const SHOWN_TEST_MAIL = 20;

export function readProductionEmail(
  project: Project,
  opts: { canManage: boolean; environment?: string | null; orgId?: string; now?: number },
): ProductionEmailResponse {
  const { canManage, environment = null, orgId = getActiveOrgId(), now = Date.now() } = opts;
  const key = { orgId, projectId: project.id };
  const mail = publicMail();
  const sender = mail && getSender(key);
  const label = getAddressLabel(key);
  const domain = sender && senderDomain(key);
  const missing = domain ? domainMissing(domain) : [];
  const today = new Date(now).toISOString().slice(0, 10);
  const countsToday = sender?.today === today;
  const figures =
    sender &&
    appMailFigures(project.id, Math.max(now - RATE_WINDOW_MS, sender.countFrom), now + 1, orgId);
  return {
    ...mailStatus(key, now),
    address: mail && label ? `${label}@${mail.appsBase}` : null,
    today: sender && {
      sent: countsToday ? sender.todayTransactional : 0,
      limit: mail.limits.transactionalPerDay,
      announcements: countsToday ? sender.todayAnnouncements : 0,
      announcementLimit: mail.limits.announcementsPerDay,
    },
    rates: figures && {
      sent: figures.transactional.sent + figures.announcement.sent,
      ...{ bounces: figures.bounces, complaints: figures.complaints },
      ...{ maxBounceRate: MAX_BOUNCE_RATE, maxComplaintRate: MAX_COMPLAINT_RATE },
    },
    subscribers: sender && sender.subscribers,
    stop: figures && figures.stop,
    domain: domain && {
      hostname: domain.hostname,
      ready: !missing.length && sender.domainVerified && sender.domain === domain.hostname,
      detail:
        sender.domainProblem ??
        (missing.length
          ? `Missing: ${missing.join('; ')}.`
          : sender.domainVerified
            ? null
            : 'The mail service has not confirmed the domain yet.'),
      records: mailRecords(domain.id).map(({ source: _source, ...r }) => r),
    },
    announcements: listAnnouncements(key, SHOWN_ANNOUNCEMENTS).map((a) => ({
      ...{ id: a.id, subject: a.subject, text: a.text, recipients: a.recipients, sent: a.sent },
      ...{ askedBy: a.askedBy, state: a.state, detail: a.detail, createdAt: a.createdAt },
    })),
    messages: listMessages(key, SHOWN_MESSAGES).map((m) => ({
      ...{ id: m.id, kind: m.kind, recipient: maskAddress(m.recipient) },
      ...{ state: m.state, detail: m.detail, createdAt: m.created_at },
    })),
    testMail: listSinkMessages(key, environment, SHOWN_TEST_MAIL),
    canManage,
  };
}

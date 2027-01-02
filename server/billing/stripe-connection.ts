/**
 * The Stripe account of a self-running project, live and sandbox.
 *
 * What other modules use. Nothing else makes a Stripe client or reads a key:
 *   - {@link stripeFor}: a client with the Hub key, for products, prices and reading
 *   - {@link stripeStatus}: whether there is a connection and how it stands
 *   - `stripe-app-env.ts`: how the app key reaches an environment
 *
 * A person connects, replaces and disconnects. What an agent asks for waits for a person
 * ({@link askForStripeChange}), and keys it sends are neither read nor stored: once a
 * person allows it, they enter the keys themselves.
 */
import { createHash } from 'crypto';
import {
  askPerson,
  registerWaitingWork,
  requirePersonFor,
  settleWaitingWork,
} from '../always-ask.js';
import { PAYMENT_ACCOUNT_CHANGE } from '../always-ask-kinds.js';
import type { ApprovalRequest } from '../approvals-store.js';
import { getActiveOrgId, getOrgsDb } from '../orgs.js';
import type { ProjectKey } from '../preview/production-domains-store.js';
import { hostnamesOf, publicUrlOf } from '../preview/production-domains.js';
import {
  getCurrentInstanceId,
  getInstance,
  type ProductionInstance,
} from '../preview/production-environment-store.js';
import type { Project } from '../types.js';
import {
  STRIPE_ACCOUNT_SHARED,
  STRIPE_ACCOUNT_UNKNOWN,
  STRIPE_KEY_NAMES,
  STRIPE_WEBHOOK_PATH,
  STRIPE_WRITES,
  sharedAccountWarning,
  type BillingConnectionResponse,
  type ConnectRefusal,
  type ConnectStripeInput,
  type StripeConnectionWire,
  type StripeMode,
  type StripeRefusalWire,
  type StripeRefused,
} from '../../shared/utils/billingConnection.js';
import { appKeySince } from './stripe-app-env.js';
import { hubStripe, type HubStripe } from './stripe-client.js';
import {
  addStripeNotice,
  connectionChanges,
  deleteStripeConnection,
  deleteStripeRequest,
  endStripeRequest,
  getStripeConnection,
  getStripeRequest,
  insertStripeRequest,
  latestStripeRequest,
  othersWithAccount,
  purgeStripe,
  readStripeKeys,
  saveConfirmedWrites,
  saveStripeCheck,
  saveStripeConnection,
  saveWebhookSecret,
  type CheckedFields,
  type CheckoutSearch,
  type StoredRefusal,
  type StripeConnection,
  type StripeFault,
  type StripeRequestRow,
} from './stripe-connection-store.js';
import {
  checkKeys,
  lookAtAppKey,
  problemText,
  problemsAfter,
  wrongKey,
  type AppKeyLook,
  type CheckoutSeen,
  type KeyCheck,
  type KeyProblem,
} from './stripe-key-check.js';

const HOUR = 60 * 60_000;
export const STRIPE_CHECK_EVERY_MS = 24 * HOUR;
/** After a check that got no answer. */
export const STRIPE_RETRY_MS = HOUR;

/** `waiting.type` of a change an agent asked for. */
export const STRIPE_CHANGE_WAITING_TYPE = 'stripe_connection_change';

export type StripeAction = 'connect' | 'replace' | 'disconnect';
export type StripeResult =
  | { ok: true }
  | ({ ok: false } & Pick<ConnectRefusal, 'code' | 'sharedWith'> & { message: string });

const refuse = (code: string, message: string) => ({ ok: false, code, message }) as const;

let projectName: (key: ProjectKey) => string = (key) => key.projectId;
/** How to name a project of any organization. Call it once at boot. */
export function initStripeConnections(deps: { projectName: typeof projectName }): void {
  projectName = deps.projectName;
}

/** Another organization's project is not named to this one. */
const nameFor = (of: ProjectKey, to: ProjectKey): string =>
  of.orgId === to.orgId ? projectName(of) : 'a project in another organization of this Hub';
const refOf = (of: ProjectKey, to: ProjectKey): string =>
  of.orgId === to.orgId
    ? of.projectId
    : createHash('sha256')
        .update(JSON.stringify([of.orgId, of.projectId]))
        .digest('hex')
        .slice(0, 12);

// Connecting

const CHANGED_MEANWHILE = refuse(
  'stripe_changed_meanwhile',
  'The account was connected, replaced or disconnected while Stripe checked these keys, so they were not saved. Look at how it stands now, and try again if you still want them.',
);

const ACCOUNT = /^acct_[A-Za-z0-9]+$/;
const WEBHOOK_SECRET = /^whsec_[A-Za-z0-9_+/=]{8,}$/;
const NOT_A_SECRET =
  'That is not a webhook signing secret. Stripe shows it under Reveal secret, and it starts with whsec_.';

function accountOf(
  check: KeyCheck,
  typed: string | undefined,
): { accountId: string; accountFrom: 'stripe' | 'person' } | ReturnType<typeof refuse> {
  const { hub, app } = check.accounts;
  if (hub && app && hub !== app) {
    return refuse('stripe_accounts_differ', 'The two keys belong to different Stripe accounts.');
  }
  if (hub && app) return { accountId: hub, accountFrom: 'stripe' };
  const accountId = typed?.trim();
  if (!accountId) {
    return refuse(
      STRIPE_ACCOUNT_UNKNOWN,
      'Stripe did not say which account both keys belong to. Enter the account ID, which starts with acct_.',
    );
  }
  if (!ACCOUNT.test(accountId)) {
    return refuse('invalid_account_id', 'That is not a Stripe account ID. It starts with acct_.');
  }
  const known = hub ?? app;
  return known && known !== accountId
    ? refuse('stripe_accounts_differ', `One of the keys belongs to ${known}, not to ${accountId}.`)
    : { accountId, accountFrom: 'person' };
}

/**
 * Connect an account with two restricted keys, or put new keys in place of the ones it
 * has. Only for a person who sent the keys: this is their word for it. Nothing is stored
 * unless Stripe answered every question about both keys.
 */
export async function connectStripe(args: {
  project: Project;
  mode: StripeMode;
  input: ConnectStripeInput;
  userId: string | null;
  orgId?: string;
  /** Whether the project is still there once Stripe has answered. */
  stillThere?: () => boolean;
  now?: () => number;
}): Promise<StripeResult> {
  const { project, mode, input, userId, now = Date.now } = args;
  const key = { orgId: args.orgId ?? getActiveOrgId(), projectId: project.id };
  const keys = { hub: input.hubKey.trim(), app: input.appKey.trim() };
  const webhookSecret = input.webhookSecret?.trim() || null;
  for (const name of STRIPE_KEY_NAMES) {
    const wrong = wrongKey(name, mode, keys[name]);
    if (wrong) return refuse('wrong_stripe_key', wrong);
  }
  if (keys.hub === keys.app) {
    return refuse('wrong_stripe_key', 'Both keys are the same. The app needs a key of its own.');
  }
  if (webhookSecret && !WEBHOOK_SECRET.test(webhookSecret)) {
    return refuse('invalid_webhook_secret', NOT_A_SECRET);
  }
  if (!input.levelsConfirmed) {
    return refuse(
      'levels_not_confirmed',
      'Confirm that you set the levels as listed. Stripe does not let Agent Hub see whether a permission is Read or Write.',
    );
  }
  if (mode === 'live' && !input.managedPayments) {
    return refuse(
      'managed_payments_off',
      'Turn on Managed Payments in the Stripe Dashboard first, and confirm it here. Without it nobody handles sales tax for the app.',
    );
  }
  const changesBefore = connectionChanges(key, mode);
  const check = await checkKeys(keys);
  if (check.result === 'broken') {
    return refuse('stripe_key_refused', check.problems.map(problemText).join(' '));
  }
  if (check.result === 'unknown') {
    return refuse(
      'stripe_no_answer',
      `The keys could not be checked, so nothing was saved. ${check.detail} Try again.`,
    );
  }
  const account = accountOf(check, input.accountId);
  if ('ok' in account) return account;
  if (args.stillThere && !args.stillThere()) return refuse('no_such_project', 'Project not found.');

  return getOrgsDb()
    .transaction((): StripeResult => {
      // Also a disconnect: this must not undo what a person did after they sent it.
      if (connectionChanges(key, mode) !== changesBefore) return CHANGED_MEANWHILE;
      const others = othersWithAccount(key, mode, account.accountId);
      const sharedWith = others.map((o) => ({ id: refOf(o, key), name: nameFor(o, key) }));
      if (sharedWith.some((o) => !input.confirmSharedWith?.includes(o.id))) {
        return {
          ...refuse(STRIPE_ACCOUNT_SHARED, sharedAccountWarning(sharedWith.map((o) => o.name))),
          sharedWith,
        };
      }
      const before = getStripeConnection(key, mode);
      const kept = before?.accountId === account.accountId ? readStripeKeys(key, mode) : null;
      const at = now();
      const seen = check.newestCheckout?.managed === true ? check.newestCheckout : null;
      saveStripeConnection({
        ...{ ...key, mode, ...account, hubKey: keys.hub, appKey: keys.app },
        webhookSecret: webhookSecret ?? kept?.webhook ?? null,
        managedExpected: input.managedPayments,
        managedState: input.managedPayments ? 'active' : 'off',
        managedFrom: input.managedPayments && seen ? 'stripe' : 'person',
        managedAt: input.managedPayments && seen ? seen.at : at,
        ...{ connectedBy: userId, now: at, nextCheckAt: at + STRIPE_CHECK_EVERY_MS },
      });
      answeredByDoing(key, mode, ['connect', 'replace'], userId, at);
      return { ok: true };
    })
    .immediate();
}

/** Store the signing secret of the app's webhook, or take it away with null. */
export function setStripeWebhookSecret(
  key: ProjectKey,
  mode: StripeMode,
  secret: string | null,
): StripeResult {
  const trimmed = secret?.trim() ?? null;
  if (trimmed !== null && !WEBHOOK_SECRET.test(trimmed)) {
    return refuse('invalid_webhook_secret', NOT_A_SECRET);
  }
  return saveWebhookSecret(key, mode, trimmed) ? { ok: true } : NOT_CONNECTED;
}

const NOT_CONNECTED = refuse('stripe_not_connected', 'This project has no such Stripe account.');

/** Delete both keys. Only with a person's word for it. */
export function disconnectStripe(
  key: ProjectKey,
  mode: StripeMode,
  userId: string | null,
  now = Date.now(),
): StripeResult {
  return getOrgsDb().transaction((): StripeResult => {
    if (!deleteStripeConnection(key, mode, now)) return NOT_CONNECTED;
    answeredByDoing(key, mode, ['disconnect'], userId, now);
    return { ok: true };
  })();
}

// Changes an agent asks for

const waitingFor = (id: string) => ({ type: STRIPE_CHANGE_WAITING_TYPE, ref: id });
const what = (mode: StripeMode): string =>
  mode === 'live' ? 'live Stripe account' : 'Stripe sandbox';

/** A person did what an agent had asked for, or something that overtook it. */
function answeredByDoing(
  key: ProjectKey,
  mode: StripeMode,
  done: readonly StripeAction[],
  userId: string | null,
  now: number,
): void {
  const open = latestStripeRequest(key);
  if (!open || open.mode !== mode || !['waiting', 'allowed'].includes(open.state)) return;
  const same = done.includes(open.action);
  if (same) endStripeRequest(open.id, 'done', null, now);
  else endStripeRequest(open.id, 'failed', 'A person changed the account meanwhile.', now);
  if (open.state === 'waiting') {
    settleWaitingWork(waitingFor(open.id), same && userId ? { allowedBy: userId } : 'withdrawn');
  }
}

/** Ask the person for a change. It never happens at once, whatever the project's list says. */
export function askForStripeChange(args: {
  project: Project;
  mode: StripeMode;
  action: 'connect' | 'disconnect';
  askedBy: string;
  orgId?: string;
  now?: number;
}): StripeResult {
  const { project, mode, askedBy, now = Date.now() } = args;
  const key = { orgId: args.orgId ?? getActiveOrgId(), projectId: project.id };
  const connection = getStripeConnection(key, mode);
  if (args.action === 'disconnect' && !connection) return NOT_CONNECTED;
  const action: StripeAction = args.action === 'connect' && connection ? 'replace' : args.action;
  if (!project.autonomy?.enabled) {
    return refuse(
      'person_required',
      'Self-running is turned off for this project, so only a person signed in to Agent Hub can change its Stripe account.',
    );
  }
  const open = latestStripeRequest(key);
  if (open?.state === 'waiting') {
    return open.mode === mode && open.action === action
      ? { ok: true }
      : refuse(
          'stripe_change_waiting',
          `Another change waits for a person: ${open.action} the ${what(open.mode)}.`,
        );
  }
  // Stored first, because an answer can come as soon as the question is out.
  const id = insertStripeRequest({ ...key, mode, action, askedBy }, now);
  const request = {
    action: `${action} the ${what(mode)}`,
    target: `of ${project.name}`,
    evidence:
      action === 'disconnect'
        ? `${askedBy} wants to disconnect the ${what(mode)} ${connection!.accountId} of ${project.name}. Allowing this deletes both keys from Agent Hub. ${
            mode === 'live'
              ? 'The running app keeps its key until its next deploy or restart and cannot start checkouts after that.'
              : 'New test environments cannot start checkouts.'
          }`
        : `${askedBy} asks you to ${action === 'replace' ? 'enter new keys for' : 'connect'} the ${what(mode)} of ${project.name}. Allowing this changes nothing yet: you enter the keys yourself in Project settings, Payments.`,
    askedBy,
    waiting: waitingFor(id),
    route: `#/project-settings${encodeURIComponent(`:${project.id}:billing`)}`,
    orgId: key.orgId,
  };
  try {
    // Not a choice of the project: a payment account always needs a person.
    if (!requirePersonFor(project, PAYMENT_ACCOUNT_CHANGE, request).required) {
      askPerson(project, PAYMENT_ACCOUNT_CHANGE, request);
    }
  } catch (err) {
    deleteStripeRequest(id);
    throw err;
  }
  return { ok: true };
}

function refusedBecause(approval: ApprovalRequest): string {
  return approval.resolution === 'timeout'
    ? 'Nobody answered within 24 hours, so it was not done.'
    : approval.status === 'cancelled'
      ? 'The request was withdrawn.'
      : 'A person said no.';
}
const ENTER_KEYS = 'A person allowed it. The keys still have to be entered here.';
const NOT_PASSED_ON = 'Agent Hub could not pass on the answer, so the account was not changed.';

/** Hear what people answer. Call it once at boot. */
export function initStripeChangeApproval(): () => void {
  return registerWaitingWork(STRIPE_CHANGE_WAITING_TYPE, {
    tell: (approval) => {
      const request = getStripeRequest(approval.waiting!.ref);
      // Done by a person meanwhile, or its project is gone.
      if (request?.state !== 'waiting') return true;
      if (approval.status !== 'allowed') {
        endStripeRequest(request.id, 'denied', refusedBecause(approval));
        return true;
      }
      if (request.action !== 'disconnect') {
        endStripeRequest(request.id, 'allowed', ENTER_KEYS);
        return true;
      }
      getOrgsDb().transaction(() => {
        // Gone already is what was asked for.
        deleteStripeConnection(request, request.mode);
        endStripeRequest(request.id, 'done', null);
      })();
      return true;
    },
    end: (approval) => {
      const request = getStripeRequest(approval.waiting!.ref);
      if (!request) return null;
      const how =
        approval.status === 'allowed'
          ? NOT_PASSED_ON
          : `${refusedBecause(approval)} The Stripe account was not changed.`;
      if (request.state === 'waiting' && endStripeRequest(request.id, 'failed', how)) return how;
      // A second try after the notice failed.
      return request.state === 'failed' && request.detail === how ? how : null;
    },
  });
}

// Checking

/** What is wrong now, as far as anything is known. */
const faultsOf = (
  c: Pick<StripeConnection, 'state' | 'managedState' | 'managedExpected' | 'refusals'>,
): StripeFault[] => [
  ...(c.state === 'broken' ? (['keys'] as const) : []),
  ...(c.managedExpected && c.managedState === 'off' ? (['managed_payments'] as const) : []),
  ...openRefusals(c).map((r) => r.what),
];
const openRefusals = (c: Pick<StripeConnection, 'refusals'>): StoredRefusal[] =>
  c.refusals.filter((r) => r.endedAt === null);

const REPORTED = 'The app reports this; Agent Hub could not confirm it with Stripe.';
const REFUSAL_NOTICES: Record<
  StripeRefused,
  (name: string, managed: boolean) => Record<'began' | 'ended', { title: string; body: string }>
> = {
  checkout: (name, managed) => ({
    began: {
      title: `${name}: Stripe refuses checkouts`,
      body: `Stripe answered a live checkout of ${name} with 400 invalid_request_error and no error code, so people may not be able to pay. That does not say why. One cause is that Managed Payments is not active: look under Settings, Managed Payments in the Stripe Dashboard. If it is active there, the app asks for something Stripe does not take. ${REPORTED}`,
    },
    ended: {
      title: `${name}: checkouts work again`,
      body: `Stripe has a recent checkout of ${name}, so they go through.${
        managed ? ' It uses Managed Payments, so that is active.' : ''
      }`,
    },
  }),
  checkout_permission: (name) => ({
    began: {
      title: `${name}: the App key cannot start checkouts`,
      body: `Stripe refused a live checkout of ${name}, because the App key does not have Write on "Checkout Sessions". Nobody can pay until you set it in the Stripe Dashboard, under Developers, API keys. ${REPORTED}`,
    },
    ended: {
      title: `${name}: the App key can start checkouts again`,
      body: `Stripe has a recent checkout of ${name}, so they go through.`,
    },
  }),
  portal_permission: (name) => ({
    began: {
      title: `${name}: the App key cannot open the customer portal`,
      body: `Stripe refused to open the customer portal of ${name}, because the App key does not have Write on "Customer Portal". Subscribers cannot cancel or change their plan until you set it in the Stripe Dashboard, under Developers, API keys. Enter the keys again in Project settings, Payments after that, since Stripe does not show Agent Hub when a portal opens. ${REPORTED}`,
    },
    // Only new keys end it, and they begin a new record.
    ended: { title: `${name}: the customer portal`, body: 'The App key was replaced.' },
  }),
};

function noticeOf(
  fault: StripeFault,
  stands: boolean,
  mode: StripeMode,
  name: string,
  problems: string[],
  managed: boolean,
): { title: string; body: string } {
  if (fault !== 'keys' && fault !== 'managed_payments') {
    return REFUSAL_NOTICES[fault](name, managed)[stands ? 'began' : 'ended'];
  }
  const which = mode === 'live' ? 'Stripe account' : 'Stripe sandbox';
  if (fault === 'keys') {
    return stands
      ? {
          title: `${name}: a Stripe key stopped working`,
          body: `There is a problem with the ${which} of ${name}. ${problems.join(' ')} Replace the keys in Project settings, Payments.`,
        }
      : {
          title: `${name}: the Stripe keys work again`,
          body: `The ${which} of ${name} passed its check.`,
        };
  }
  return stands
    ? {
        title: `${name}: Managed Payments is turned off`,
        body: `The newest checkout in the ${which} of ${name} was made without Managed Payments, so Stripe does not handle sales tax and disputes for it. Look under Settings, Managed Payments in the Stripe Dashboard.`,
      }
    : {
        title: `${name}: Managed Payments is active again`,
        body: `The newest checkout in the ${which} of ${name} uses Managed Payments.`,
      };
}

const checking = new Set<string>();

/**
 * Ask Stripe about a connection's keys now and keep what it said. A check without an
 * answer changes neither the state nor what the owner was told. Never throws.
 */
export async function checkStripeConnection(
  key: ProjectKey,
  mode: StripeMode,
  now: () => number = Date.now,
): Promise<void> {
  const asked = getStripeConnection(key, mode);
  if (!asked || checking.has(asked.id)) return;
  checking.add(asked.id);
  try {
    const keys = readStripeKeys(key, mode);
    if (!keys) return;
    const check = await checkKeys(keys);
    getOrgsDb()
      .transaction(() => {
        const before = getStripeConnection(key, mode);
        // Replaced or disconnected meanwhile.
        if (before?.id !== asked.id) return;
        keepCheck(before, check, now());
      })
      .immediate();
  } catch (err) {
    console.error(`[stripe] the check of ${key.projectId} (${mode}) failed:`, err);
  } finally {
    checking.delete(asked.id);
  }
}

/**
 * The account can have checkouts of other projects, of an app outside Agent Hub and of
 * Payment Links, made with other keys. They say nothing about this app or its key. Its own
 * lead the buyer back to one of its addresses.
 */
function ownCheckouts(c: StripeConnection, checkouts: readonly CheckoutSeen[]): CheckoutSeen[] {
  // One from before the keys were entered says nothing about now.
  const recent = checkouts.filter((s) => s.at > c.connectedAt);
  const own = new Set(hostnamesOf(c).map((name) => `https://${name}`));
  return recent.filter((s) => s.returnsTo !== null && own.has(s.returnsTo));
}

/** Since when visitors get an app with the connected app key, or null when they do not. */
function appUsesKeySince(c: StripeConnection): number | null {
  const instance = liveInstance(c);
  const given = instance && appKeySince(instance);
  return given ? Math.max(given, instance.liveSince!) : null;
}
/** What visitors get now, or null while it does not run. */
function liveInstance(c: StripeConnection): ProductionInstance | null {
  const instance = getInstance(getCurrentInstanceId(c.orgId, c.projectId) ?? '');
  return instance?.liveSince && instance.endedAt === null ? instance : null;
}

/** A checkout made shortly before a refusal shows that they work, too. */
const WORKED_JUST_NOW_MS = 10 * 60_000;
const CHECKOUT_REFUSALS: readonly StripeRefused[] = ['checkout', 'checkout_permission'];

/**
 * What the newest checkouts of the account show: whether Managed Payments was used, which
 * is the same for everyone in the account. Only the app's own show that a refusal is over,
 * and that the key the app runs with has Write.
 */
function withCheckouts(c: StripeConnection, checkouts: readonly CheckoutSeen[], now: number) {
  // A search can come to older ones than were seen already.
  const since = c.managedFrom === 'stripe' ? (c.managedAt ?? 0) : 0;
  const seen = checkouts.find((s) => s.managed !== null && s.at > c.connectedAt && s.at >= since);
  const own = ownCheckouts(c, checkouts);
  const after = (at: number | null) => at !== null && own.some((s) => s.at > at);
  const confirms = c.mode === 'live' && after(appUsesKeySince(c));
  return {
    ...(seen
      ? {
          ...{ managedState: seen.managed ? ('active' as const) : ('off' as const) },
          ...{ managedFrom: 'stripe' as const, managedAt: seen.at },
        }
      : { managedState: c.managedState, managedFrom: c.managedFrom, managedAt: c.managedAt }),
    refusals: c.refusals.map((r) =>
      r.endedAt === null &&
      CHECKOUT_REFUSALS.includes(r.what) &&
      // As for a new one, whose search may still go on. Also, a line printed over and over
      // cannot hold it open.
      after(r.lastAt - WORKED_JUST_NOW_MS)
        ? { ...r, endedAt: now }
        : r,
    ),
    writesConfirmed: confirms
      ? [...new Set([...c.writesConfirmed, REFUSED_PERMISSION.checkout_permission])]
      : c.writesConfirmed,
  };
}

function keepCheck(before: StripeConnection, check: KeyCheck, now: number): void {
  const problems = problemsAfter(before.problems, check);
  const shown = withCheckouts(before, check.newestCheckout ? [check.newestCheckout] : [], now);
  // Stripe confirms what the app said: one fault from now on, which the owner knows of.
  const confirmed = (r: StoredRefusal): boolean =>
    r.endedAt === null &&
    r.what !== 'checkout' &&
    problems.some((p) => lacks(p, REFUSED_PERMISSION[r.what as 'portal_permission']));
  const known = shown.refusals.filter((r) => confirmed(r) && before.notified.includes(r.what));
  const nothingNew = known.length > 0 && known.length === problems.length;
  keepAndTell(
    {
      ...before,
      notified: [
        ...before.notified.filter((f) => !known.some((r) => r.what === f)),
        ...(nothingNew && !before.notified.includes('keys') ? (['keys'] as const) : []),
      ],
    },
    {
      ...shown,
      refusals: shown.refusals.map((r) => (confirmed(r) ? { ...r, endedAt: now } : r)),
      state: problems.length ? 'broken' : 'working',
      problems,
      checkResult: check.result,
      checkDetail: check.result === 'unknown' ? check.detail : null,
      checkedAt: now,
      nextCheckAt: now + (check.detail === null ? STRIPE_CHECK_EVERY_MS : STRIPE_RETRY_MS),
    },
    now,
  );
}

const DAY = 24 * HOUR;

/** Store how a connection stands, and tell the owner what began or ended with that. */
function keepAndTell(
  before: StripeConnection,
  after: Omit<CheckedFields, 'notified'>,
  now: number,
): void {
  const faults = faultsOf({ ...after, managedExpected: before.managedExpected });
  const begun = faults.filter((f) => !before.notified.includes(f));
  // What the app reports can come and go. The next round tells it if it still stands then.
  // Nor is it told before the search for a checkout that contradicts it came to its end.
  const tooSoon = (f: StripeFault): boolean =>
    after.refusals.some(
      (r) =>
        r.what === f &&
        ((r.toldAt !== null && now - r.toldAt < DAY) || (r.search?.after ?? null) !== null),
    );
  const news = begun.filter((f) => !tooSoon(f));
  saveStripeCheck(before.id, {
    ...after,
    refusals: after.refusals.map((r) => (news.includes(r.what) ? { ...r, toldAt: now } : r)),
    notified: faults.filter((f) => !begun.includes(f) || news.includes(f)),
  });
  const tell = (fault: StripeFault, stands: boolean): void =>
    addStripeNotice(
      {
        ...{ orgId: before.orgId, projectId: before.projectId },
        sourceKey: `stripe:${before.id}:${fault}:${stands ? 'on' : 'off'}:${now}`,
        ...noticeOf(
          ...([fault, stands, before.mode, projectName(before)] as const),
          after.problems.map(problemText),
          after.managedState === 'active' && after.managedFrom === 'stripe',
        ),
      },
      now,
    );
  for (const fault of news) tell(fault, true);
  for (const fault of before.notified) if (!faults.includes(fault)) tell(fault, false);
}

// What the app reports

const REFUSED_PERMISSION = {
  checkout_permission: 'Checkout Sessions',
  portal_permission: 'Customer Portal',
} as const;
const lacks = (p: KeyProblem, permission: string): boolean =>
  p.key === 'app' && p.what === 'missing' && p.permission === permission;

/** Most requests of one look, and how many checkouts each reads. */
const LOOK_PAGES = 5;
const LOOK_PAGE = 100;
/** Stripe may list a checkout a little after it was made. */
const LISTED_LATE_MS = 60_000;

const looking = new Set<string>();
/** The newest time a kind was reported while Stripe was being asked about it. */
const reportedMeanwhile = new Map<string, number>();
/** When something was seen that makes another look pointless for ten minutes. */
const contradicted = new Map<string, number>();

/**
 * What Stripe shows about a refusal, read with the app key. Null when the keys are gone.
 *
 * The newest checkout can be another's, so the time of `search` is read page by page. What
 * is left after {@link LOOK_PAGES} comes with the next look, from where `search` of the answer says: no
 * checkout is passed over, however many others make.
 */
async function look(
  c: StripeConnection,
  what: StripeRefused,
  search: CheckoutSearch,
  now: number,
): Promise<(AppKeyLook & { search?: CheckoutSearch }) | null> {
  const keys = readStripeKeys(c, c.mode);
  if (!keys) return null;
  if (what === 'portal_permission') return lookAtAppKey(keys.app, permissionOf(what));
  const checkouts: CheckoutSeen[] = [];
  let { after } = search;
  const { from, to } = search;
  for (let page = 0; page < LOOK_PAGES; page++) {
    const found = await lookAtAppKey(keys.app, permissionOf(what), {
      limit: LOOK_PAGE,
      created: { gte: Math.floor(from / 1000), lt: Math.ceil(to / 1000) },
      ...(after !== null && { starting_after: after }),
    });
    checkouts.push(...found.checkouts);
    if (found.outcome !== 'allowed') return { ...found, checkouts, search: { from, to, after } };
    after = found.next;
    if (after === null) {
      const rest = { from: Math.max(from, to - LISTED_LATE_MS), to: now, after };
      return { ...found, checkouts, search: rest };
    }
  }
  return { outcome: 'allowed', checkouts, next: after, search: { from, to, after } };
}
const permissionOf = (what: StripeRefused) =>
  what === 'portal_permission' ? REFUSED_PERMISSION[what] : REFUSED_PERMISSION.checkout_permission;

/**
 * The app behind `seen` said at `at` that Stripe refused it something. Call it through
 * `stripe-refusals.ts`, which decides what such a line means and whether it counts.
 *
 * What one read request then shows decides: when Stripe denies the read or the key, the
 * ordinary check says so and the report is not needed. A checkout of this app since, or in
 * the ten minutes before, contradicts it. Otherwise, and when Stripe gives no answer, it
 * stands as reported and not confirmed. Never throws.
 */
export async function noteStripeRefusal(
  seen: StripeConnection,
  what: StripeRefused,
  at: number,
  now: () => number = Date.now,
): Promise<void> {
  const claim = `${seen.id}:${what}`;
  if (looking.has(claim)) {
    // Its line is not read again, so the look that is under way takes it along.
    reportedMeanwhile.set(claim, Math.max(reportedMeanwhile.get(claim) ?? 0, at));
    return;
  }
  looking.add(claim);
  try {
    /** As it is now, unless the keys were replaced or taken away since the line was seen. */
    const current = () => {
      const c = getStripeConnection(seen, seen.mode);
      return c?.id === seen.id ? c : null;
    };
    const isOpen = (c: StripeConnection) => openRefusals(c).find((r) => r.what === what);
    const c = current();
    if (!c) return;
    if (isOpen(c)) {
      getOrgsDb()
        .transaction(() => {
          const before = current();
          if (!before || !isOpen(before)) return;
          const refusals = before.refusals.map((r) =>
            r.what === what ? { ...r, lastAt: Math.max(r.lastAt, at) } : r,
          );
          saveStripeCheck(before.id, { ...before, refusals });
        })
        .immediate();
      return;
    }
    // Found by Stripe's own answer, which says more.
    const known = (p: KeyProblem) =>
      p.key === 'app' && (p.what === 'refused' || lacks(p, permissionOf(what)));
    if (c.problems.some(known)) return;
    if (at - (contradicted.get(claim) ?? -Infinity) < WORKED_JUST_NOW_MS) return;
    // To the next whole second, which is as exact as Stripe's times are.
    const recent = { from: at - WORKED_JUST_NOW_MS, to: now() + 1000, after: null };
    const found = await look(c, what, recent, now());
    if (!found) return;
    if (found.outcome === 'denied' || found.outcome === 'refused') {
      contradicted.set(claim, now());
      return await checkStripeConnection(c, c.mode, now);
    }
    getOrgsDb()
      .transaction(() => {
        const before = current();
        if (!before || isOpen(before)) return;
        const shown = { ...before, ...withCheckouts(before, found.checkouts, now()) };
        const lastAt = Math.max(at, reportedMeanwhile.get(claim) ?? 0);
        const workedAt =
          what === 'portal_permission'
            ? -Infinity
            : Math.max(-Infinity, ...ownCheckouts(before, found.checkouts).map((s) => s.at));
        if (workedAt > lastAt - WORKED_JUST_NOW_MS) {
          contradicted.set(claim, workedAt);
          keepAndTell(before, shown, now());
          return;
        }
        const earlier = shown.refusals.find((r) => r.what === what);
        const refusal: StoredRefusal = {
          ...{ what, lastAt, endedAt: null, toldAt: earlier?.toldAt ?? null },
          // Only the last of them stands when a checkout went through in between.
          since: workedAt > at - WORKED_JUST_NOW_MS ? lastAt : at,
          ...(found.search && { search: found.search }),
        };
        const refusals = [...shown.refusals.filter((r) => r.what !== what), refusal];
        keepAndTell(before, { ...shown, refusals }, now());
      })
      .immediate();
  } catch (err) {
    console.error(`[stripe] a refusal reported by ${seen.projectId} was not kept:`, err);
  } finally {
    looking.delete(claim);
    reportedMeanwhile.delete(claim);
  }
}

/**
 * Whether what the app reported is over, by the checkouts Stripe has.
 * Also tells what was not told at once. Never throws.
 */
export async function lookAtRefusals(
  c: StripeConnection,
  now: () => number = Date.now,
): Promise<void> {
  try {
    const asked = openRefusals(c).filter((r) => CHECKOUT_REFUSALS.includes(r.what));
    const checkouts: CheckoutSeen[] = [];
    const searches = new Map<StoredRefusal['what'], CheckoutSearch>();
    for (const r of asked) {
      // Anew up to now when nothing of the last search is left to read.
      const last = r.search ?? { from: r.since - WORKED_JUST_NOW_MS, to: 0, after: null };
      const search = last.after === null ? { ...last, to: now() + 1000 } : last;
      const found = await look(c, r.what, search, now());
      checkouts.push(...(found?.checkouts ?? []));
      if (found?.search) searches.set(r.what, found.search);
    }
    checkouts.sort((a, b) => b.at - a.at);
    getOrgsDb()
      .transaction(() => {
        const before = getStripeConnection(c, c.mode);
        if (before?.id !== c.id) return;
        const shown = withCheckouts(before, checkouts, now());
        const refusals = shown.refusals.map(({ search: _done, ...r }) => {
          const same = asked.some((a) => a.what === r.what && a.since === r.since);
          const search = same ? searches.get(r.what) : _done;
          return r.endedAt === null && search ? { ...r, search } : r;
        });
        keepAndTell(before, { ...before, ...shown, refusals }, now());
      })
      .immediate();
  } catch (err) {
    console.error(`[stripe] the look at ${c.projectId} failed:`, err);
  }
}

const WRITES = { products: 'Products', prices: 'Prices' } as const;

/** Stripe refused a write for the lack of a permission, which no check can find out. */
function noteWriteDenied(c: StripeConnection, what: keyof typeof WRITES): void {
  getOrgsDb()
    .transaction(() => {
      const before = getStripeConnection(c, c.mode);
      const permission = WRITES[what];
      if (before?.id !== c.id) return;
      if (before.problems.some((p) => p.what === 'read_only' && p.permission === permission))
        return;
      const problems = [...before.problems, { key: 'hub', what: 'read_only', permission } as const];
      keepAndTell(before, { ...before, state: 'broken', problems }, Date.now());
    })
    .immediate();
}

/** A write went through, which shows what no check can: the key has Write on it. */
function noteWriteWorked(c: StripeConnection, what: keyof typeof WRITES): void {
  const now = getStripeConnection(c, c.mode);
  const permission = WRITES[what];
  if (now?.id !== c.id || now.writesConfirmed.includes(permission)) return;
  saveConfirmedWrites(c.id, [...now.writesConfirmed, permission]);
}

// What others read

export type StripeStatus =
  | { connected: false }
  | {
      connected: true;
      accountId: string;
      /** Empty while the keys work. */
      problems: string[];
      managedPayments: StripeConnection['managedState'];
      /** What the app says Stripe refuses it. Not confirmed, so not a problem of the keys. */
      refusals: StripeRefusalWire[];
      checkedAt: number;
      /** The last try got no answer, so the rest is from before. */
      unanswered: boolean;
    };

export function stripeStatus(key: ProjectKey, mode: StripeMode): StripeStatus {
  const c = getStripeConnection(key, mode);
  return c
    ? {
        ...{ connected: true, accountId: c.accountId, problems: c.problems.map(problemText) },
        ...{ managedPayments: c.managedState, checkedAt: c.checkedAt },
        refusals: refusalWires(c),
        unanswered: c.checkResult === 'unknown',
      }
    : { connected: false };
}

/** A client with the Hub key. None while the last check found something wrong with it. */
export function stripeFor(
  key: ProjectKey,
  mode: StripeMode,
): { ok: true; accountId: string; stripe: HubStripe } | { ok: false; reason: string } {
  const c = getStripeConnection(key, mode);
  const keys = c && readStripeKeys(key, mode);
  if (!c || !keys) return { ok: false, reason: 'The project has no Stripe account connected.' };
  const wrong = c.problems.filter((p) => p.key === 'hub').map(problemText);
  return wrong.length
    ? { ok: false, reason: wrong.join(' ') }
    : {
        ok: true,
        accountId: c.accountId,
        stripe: hubStripe(keys.hub, (what, write) =>
          (write === 'worked' ? noteWriteWorked : noteWriteDenied)(c, what),
        ),
      };
}

const refusalWires = (c: StripeConnection): StripeRefusalWire[] =>
  openRefusals(c).map(({ what, since, lastAt }) => ({ what, since, lastAt }));

function wireOf(c: StripeConnection): StripeConnectionWire {
  return {
    ...{ mode: c.mode, accountId: c.accountId, accountFrom: c.accountFrom },
    ...{ hubKeyLast4: c.hubKeyLast4, appKeyLast4: c.appKeyLast4 },
    ...{ hasWebhookSecret: c.hasWebhookSecret, state: c.state },
    problems: c.problems.map(problemText),
    lastCheck: { at: c.checkedAt, result: c.checkResult, detail: c.checkDetail },
    managedPayments: {
      ...{ expected: c.managedExpected, state: c.managedState },
      ...{ from: c.managedFrom, at: c.managedAt },
    },
    refusals: refusalWires(c),
    appHasKey: c.mode === 'live' && liveInstance(c) ? appUsesKeySince(c) !== null : null,
    unconfirmedWrites: STRIPE_WRITES.filter((w) => !c.writesConfirmed.includes(w.permission)),
    connectedAt: c.connectedAt,
    sharedWith: othersWithAccount(c, c.mode, c.accountId).map((o) => nameFor(o, c)),
  };
}

export function readBillingConnection(
  project: Project,
  canChange: boolean,
  orgId = getActiveOrgId(),
): BillingConnectionResponse {
  const key = { orgId, projectId: project.id };
  const wire = (mode: StripeMode) => {
    const c = getStripeConnection(key, mode);
    return c && wireOf(c);
  };
  const request: StripeRequestRow | null = latestStripeRequest(key);
  const address = publicUrlOf(project.id, orgId);
  return {
    ...{ live: wire('live'), sandbox: wire('sandbox') },
    request: request && {
      ...{ mode: request.mode, action: request.action, askedBy: request.askedBy },
      ...{ state: request.state, detail: request.detail, createdAt: request.createdAt },
    },
    webhookUrl: address && `${address.replace(/\/+$/, '')}${STRIPE_WEBHOOK_PATH}`,
    canChange,
  };
}

/** Everything of a deleted project, and what an agent asked for it. */
export function forgetStripe(key: ProjectKey): void {
  const request = latestStripeRequest(key);
  purgeStripe(key);
  if (request?.state === 'waiting') settleWaitingWork(waitingFor(request.id), 'withdrawn');
}

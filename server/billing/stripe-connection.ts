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
import { publicUrlOf } from '../preview/production-domains.js';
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
} from '../../shared/utils/billingConnection.js';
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
  type StripeConnection,
  type StripeFault,
  type StripeRequestRow,
} from './stripe-connection-store.js';
import {
  checkKeys,
  problemText,
  problemsAfter,
  wrongKey,
  type KeyCheck,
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
    if (!deleteStripeConnection(key, mode)) return NOT_CONNECTED;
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
const faultsOf = (c: Pick<StripeConnection, 'state' | 'managedState' | 'managedExpected'>) => [
  ...(c.state === 'broken' ? (['keys'] as const) : []),
  ...(c.managedExpected && c.managedState === 'off' ? (['managed_payments'] as const) : []),
];

function noticeOf(
  fault: StripeFault,
  stands: boolean,
  mode: StripeMode,
  name: string,
  problems: string[],
): { title: string; body: string } {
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

function keepCheck(before: StripeConnection, check: KeyCheck, now: number): void {
  // One from before the keys were entered says nothing about now.
  const seen =
    check.newestCheckout && check.newestCheckout.at > before.connectedAt
      ? check.newestCheckout
      : null;
  const managed: Pick<CheckedFields, 'managedState' | 'managedFrom' | 'managedAt'> = seen
    ? { managedState: seen.managed ? 'active' : 'off', managedFrom: 'stripe', managedAt: seen.at }
    : before;
  const problems = problemsAfter(before.problems, check);
  keepAndTell(
    before,
    {
      ...{ managedState: managed.managedState, managedFrom: managed.managedFrom },
      managedAt: managed.managedAt,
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

/** Store how a connection stands, and tell the owner what began or ended with that. */
function keepAndTell(
  before: StripeConnection,
  after: Omit<CheckedFields, 'notified'>,
  now: number,
): void {
  const faults = faultsOf({ ...after, managedExpected: before.managedExpected });
  saveStripeCheck(before.id, { ...after, notified: faults });
  const tell = (fault: StripeFault, stands: boolean): void =>
    addStripeNotice(
      {
        ...{ orgId: before.orgId, projectId: before.projectId },
        sourceKey: `stripe:${before.id}:${fault}:${stands ? 'on' : 'off'}:${now}`,
        ...noticeOf(
          ...([fault, stands, before.mode, projectName(before)] as const),
          after.problems.map(problemText),
        ),
      },
      now,
    );
  for (const fault of faults) if (!before.notified.includes(fault)) tell(fault, true);
  for (const fault of before.notified) if (!faults.includes(fault)) tell(fault, false);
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

/**
 * Who may change what about a plan, and what waits for a person.
 *
 * A person changes anything, and keeps to the limits of the plan like everybody: to go past
 * one they change it first, or with the same save. The product owner agent changes a price
 * alone when nothing else changes, a person has set the lowest price, the highest and the
 * largest step, and the new price breaks no limit. Everything else an agent asks for waits
 * for a person, and limits it cannot even ask about.
 *
 * Nobody moves existing subscribers here. The Hub key may read subscriptions and not write
 * them, so once a person allowed it, they do it in Stripe, and the Hub counts who is left.
 * A request names how many pay which earlier price of one account. What was allowed is that
 * and nothing else: when another account or other numbers stand there by the time of the
 * answer, the person is asked again.
 */
import { randomUUID } from 'crypto';
import {
  askPerson,
  registerWaitingWork,
  requirePersonFor,
  settleWaitingWork,
} from '../always-ask.js';
import { PLAN_CHANGE } from '../always-ask-kinds.js';
import type { ApprovalRequest } from '../approvals-store.js';
import { stayInOrg } from '../org-work.js';
import { getActiveOrgId } from '../orgs.js';
import type { ProjectKey } from '../preview/production-domains-store.js';
import { automaticWorkRefusal, automaticWorkRefusalDetail } from '../project-autonomy.js';
import type { Project } from '../types.js';
import {
  BILLING_REFUSALS,
  DEFAULT_CHANGE_EVERY_DAYS,
  DEFAULT_TAX_CODE,
  PLANS_COPY,
  REFUSED_BILLINGS,
  limitProblems,
  limitsAreSet,
  planChangeText,
  planDifferences,
  planPriceText,
  planProblem,
  toAmount,
  type PlanBilling,
  type PlanChangeKind,
  type PlanCommand,
  type PlanInput,
  type PlanValues,
} from '../../shared/utils/billingPlans.js';
import { isConnected, leadingMode, openAccount } from './plan-catalog.js';
import { RETRY_MS, applyPlanChange, onAllowedMove } from './plan-apply.js';
import {
  currentPrice,
  getPlan,
  getPlanChange,
  insertPlanChange,
  listOpenPlanChanges,
  listPlans,
  movePlanChange,
  type NewPlanChange,
  type Payers,
  type Plan,
  type PlanActorKind,
  type PlanChange,
} from './plan-catalog-store.js';
import { countOnEarlierPrices, reconcilePlans } from './plan-reconcile.js';

/** `waiting.type` of a change an agent asked for. */
export const PLAN_CHANGE_WAITING_TYPE = 'billing_plan_change';

export interface PlanActor {
  kind: PlanActorKind;
  name: string;
  userId: string | null;
}
export type PlanResult =
  | { ok: true; waiting: boolean }
  | { ok: false; code: string; message: string };

const refuse = (code: string, message: string) => ({ ok: false, code, message }) as const;
type Refusal = ReturnType<typeof refuse>;
const isRefusal = (v: object): v is Refusal => 'ok' in v && v.ok === false;

const PERSON_ONLY = (what: string) =>
  refuse('person_required', `Only a person signed in to Agent Hub can ${what}.`);

// What is asked for

const NO_LIMITS = { lowest: null, highest: null, step: null };

function checked(values: PlanValues): PlanValues | Refusal {
  const problem = planProblem(values);
  return problem ? refuse('invalid_plan', problem) : values;
}

/** The plan as it would be, or why it cannot be. */
function valuesAfter(before: PlanValues | null, input: PlanInput): PlanValues | Refusal {
  const asked = input.billing ?? before?.billing ?? 'month';
  if (REFUSED_BILLINGS.includes(asked as never)) {
    return refuse('not_supported_by_provider', BILLING_REFUSALS[asked as 'usage']);
  }
  const billing = asked as PlanBilling;
  const sort = (b: PlanBilling) => (b === 'month' || b === 'year' ? 'subscription' : b);
  if (before && sort(before.billing) !== sort(billing)) {
    return refuse(
      'another_kind_of_plan',
      'A free plan, a subscription and a one-time purchase cannot become one another. Add a new plan and take this one off sale.',
    );
  }
  const currency = input.currency ?? before?.currency ?? 'usd';
  const name = (input.name ?? before?.name ?? '').trim();
  if (billing === 'free') {
    if (input.price) return refuse('invalid_plan', 'A free plan has no price.');
    return checked({
      ...{ name, billing, amount: 0, currency, taxCode: null, ...NO_LIMITS },
      ...{ trialDays: input.trialDays ?? 0, everyDays: DEFAULT_CHANGE_EVERY_DAYS },
    });
  }
  const money = (value: number | null | undefined, old: number | null | undefined) =>
    value === undefined ? (old ?? null) : value === null ? null : toAmount(value, currency);
  const amount = money(input.price, before?.amount);
  if (amount === null) {
    return refuse('invalid_plan', `Enter a price ${currency.toUpperCase()} can hold, such as 20.`);
  }
  const limits = input.limits ?? {};
  if (before && before.currency !== currency && !input.limits && before.lowest !== null) {
    return refuse(
      'invalid_plan',
      'The limits are in the old currency. Send new ones with the new currency.',
    );
  }
  for (const field of ['lowest', 'highest', 'step'] as const) {
    const value = limits[field];
    if (typeof value === 'number' && toAmount(value, currency) === null) {
      return refuse('invalid_plan', 'A limit is not an amount of this currency.');
    }
  }
  return checked({
    ...{ name, billing, amount, currency },
    trialDays: input.trialDays ?? before?.trialDays ?? 0,
    taxCode: input.taxCode ?? before?.taxCode ?? DEFAULT_TAX_CODE,
    lowest: money(limits.lowest, before?.lowest),
    highest: money(limits.highest, before?.highest),
    step: money(limits.step, before?.step),
    everyDays: limits.everyDays ?? before?.everyDays ?? DEFAULT_CHANGE_EVERY_DAYS,
  });
}

const pick = (v: PlanValues, fields: ReadonlyArray<keyof PlanValues>): string =>
  JSON.stringify(fields.map((f) => v[f]));
const same = (a: PlanValues, b: PlanValues, ...fields: Array<keyof PlanValues>): boolean =>
  pick(a, fields) === pick(b, fields);

function kindOf(before: PlanValues, after: PlanValues): PlanChangeKind {
  if (!same(before, after, 'amount', 'currency', 'billing')) return 'price';
  return same(before, after, 'name', 'trialDays', 'taxCode') ? 'limits' : 'details';
}

const onlyAmount = (before: PlanValues, after: PlanValues): boolean =>
  same({ ...before, amount: after.amount }, after, ...(Object.keys(before) as never[]));

interface Wanted {
  planId: string;
  plan: Plan | null;
  kind: PlanChangeKind;
  after: PlanValues;
  /** Limits of the plan this breaks. */
  broken: string[];
}

function wantedBy(
  key: ProjectKey,
  command: Extract<PlanCommand, { action: 'save' | 'archive' | 'move_subscribers' }>,
  now: number,
): Wanted | Refusal {
  const plan = command.planId ? getPlan(key, command.planId) : null;
  if (command.planId && (!plan || plan.archivedAt !== null)) {
    return refuse('no_such_plan', 'This plan does not exist, or is off sale.');
  }
  if (command.action !== 'save') {
    return {
      ...{ planId: plan!.id, plan, kind: command.action, after: plan!.values, broken: [] },
    };
  }
  const after = valuesAfter(plan?.values ?? null, command.plan);
  if (isRefusal(after)) return after;
  const kind = plan ? kindOf(plan.values, after) : 'create';
  const before = plan && { ...plan.values, priceChangedAt: plan.priceChangedAt };
  const priced = after.billing !== 'free' && kind !== 'details';
  const broken = priced
    ? // Limits alone are judged by the price they would stand beside.
      limitProblems(kind === 'limits' ? null : before, after, now)
    : [];
  return { planId: plan?.id ?? randomUUID(), plan, kind, after, broken };
}

const sameName = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

// Changing

/**
 * Change the plans of a project. Resolves once Stripe has answered or is known not to. A
 * change that Stripe did not confirm is `ok`, and stands as pending until it did.
 */
export async function changePlans(args: {
  project: Project;
  actor: PlanActor;
  command: PlanCommand;
  orgId?: string;
  now?: () => number;
}): Promise<PlanResult> {
  const { project, actor, command, now = Date.now } = args;
  const key = { orgId: args.orgId ?? getActiveOrgId(), projectId: project.id };
  const person = actor.kind === 'person';
  if (command.action === 'withdraw') {
    return person ? withdraw(key, command.changeId, now()) : PERSON_ONLY('withdraw a change');
  }
  const wanted = wantedBy(key, command, now());
  if (isRefusal(wanted)) return wanted;
  if (!person) {
    const no = agentRefusal(project, command);
    if (no) return no;
  }
  if (command.action === 'move_subscribers') {
    return moveSubscribers(project, key, actor, wanted.planId, command.reason ?? null, now);
  }
  const { plan, kind, after, broken } = wanted;
  if (plan && kind !== 'archive' && planDifferences(plan.values, after).length === 0) {
    return person
      ? { ok: true, waiting: false }
      : refuse('nothing_changes', 'The plan is like this already.');
  }
  if (person && broken.length > 0) {
    return refuse(
      'outside_limits',
      `${broken.join(' ')} Change the limits of the plan if you want this price.`,
    );
  }
  if (after.billing !== 'free' && kind !== 'limits' && kind !== 'archive' && !leadingMode(key)) {
    return refuse('stripe_not_connected', PLANS_COPY.noAccount);
  }
  const alone =
    actor.kind === 'product_owner' &&
    kind === 'price' &&
    limitsAreSet(plan!.values) &&
    broken.length === 0 &&
    onlyAmount(plan!.values, after);
  const made = store(key, actor, wanted, command.reason ?? null, person || alone, now());
  if ('ok' in made) return made;
  if (made.state === 'waiting') {
    ask(project, made, broken);
    return { ok: true, waiting: true };
  }
  await applyPlanChange(made.id, now);
  const done = getPlanChange(made.id);
  if (done?.state === 'failed') {
    return refuse('plan_not_changed', `Nothing was changed. ${done.detail ?? ''}`.trim());
  }
  // Stripe did not answer, so the rest waits for the next round as well.
  if (done?.state === 'applied') await reconcilePlans(project, key, now);
  return { ok: true, waiting: false };
}

function agentRefusal(
  project: Project,
  command: Exclude<PlanCommand, { action: 'withdraw' }>,
): Refusal | null {
  if (!project.autonomy?.enabled) {
    return refuse(
      'person_required',
      'Self-running is turned off for this project, so only a person signed in to Agent Hub can change its plans.',
    );
  }
  if (command.action === 'save' && command.plan.limits) {
    return PERSON_ONLY('change the limits of a plan');
  }
  if (!command.reason?.trim()) {
    return refuse('reason_required', 'Say why in "reason". It is kept with the change.');
  }
  const held = automaticWorkRefusal(project, 'product_owner', 'price');
  return held
    ? refuse(
        'automatic_work_held',
        automaticWorkRefusalDetail(project, held) ??
          `Automatic work on this project is held: ${held}.`,
      )
    : null;
}

/** Keep what is asked for. One change of a plan is open at a time. */
function store(
  key: ProjectKey,
  actor: PlanActor,
  { planId, plan, kind, after }: Wanted,
  reason: string | null,
  atOnce: boolean,
  now: number,
  movers: Movers | null = null,
): PlanChange | PlanResult {
  const open = listOpenPlanChanges(key).filter(
    (c) =>
      c.planId === planId ||
      (kind === 'create' && c.kind === 'create' && sameName(c.after.name, after.name)),
  );
  const named = listPlans(key).find((p) => p.id !== planId && sameName(p.values.name, after.name));
  if (named && (kind === 'create' || plan?.values.name !== after.name)) {
    return refuse('name_taken', `There is a plan named "${named.values.name}" already.`);
  }
  for (const c of open) {
    if (c.state === 'pending') {
      return refuse(
        'change_pending',
        'An earlier change of this plan is not confirmed by Stripe yet. Wait for it, or withdraw it.',
      );
    }
    if (actor.kind !== 'person') {
      return c.kind === kind && JSON.stringify(c.after) === JSON.stringify(after)
        ? { ok: true, waiting: true }
        : refuse('change_waiting', 'Another change of this plan waits for a person.');
    }
  }
  for (const c of open) endOpen(c, 'A person changed the plan meanwhile.', now);
  const change: NewPlanChange = {
    ...{ ...key, planId, kind, before: plan?.values ?? null, after },
    reason: reason?.trim() || null,
    ...{ byKind: actor.kind, byUser: actor.userId, byName: actor.name },
    state: atOnce ? 'pending' : 'waiting',
    ...{ accountId: movers?.accountId ?? null, askedAbout: movers?.payers ?? null },
  };
  return insertPlanChange(change, now);
}

const waitingFor = (id: string) => ({ type: PLAN_CHANGE_WAITING_TYPE, ref: id });

function endOpen(c: PlanChange, detail: string, now: number): boolean {
  const ended = movePlanChange(c.id, c.state, 'withdrawn', { detail }, now);
  if (ended && c.state === 'waiting') settleWaitingWork(waitingFor(c.id), 'withdrawn');
  return ended;
}

function withdraw(key: ProjectKey, id: string, now: number): PlanResult {
  const c = listOpenPlanChanges(key).find((x) => x.id === id);
  if (!c || !endOpen(c, 'A person withdrew it.', now)) {
    return refuse('no_such_change', 'This change is over already.');
  }
  return { ok: true, waiting: false };
}

// Existing subscribers

const NOTICE =
  'Tell them before it applies. Many places have rules for this: California, for one, asks for a notice 7 to 30 days before a subscription costs more. Check what holds for your customers; this is no legal advice.';

interface Movers {
  plan: Plan;
  accountId: string;
  payers: Payers[];
}

/** Who pays an earlier price of the plan in the live account, as Stripe says now. */
async function findMovers(key: ProjectKey, planId: string): Promise<Movers | Refusal> {
  const opened = openAccount(key, 'live');
  if (!opened.ok) return refuse('stripe_not_connected', opened.reason);
  const at = opened.account;
  let payers: Payers[];
  try {
    payers = await countOnEarlierPrices(at, planId);
  } catch {
    return refuse(
      'stripe_no_answer',
      'Stripe did not say how many people this is about, so nobody was asked. Try again.',
    );
  }
  if (!isConnected(key, at)) {
    return refuse(
      'stripe_account_changed',
      'The Stripe account was changed while the subscribers were counted, so nobody was asked. Try again.',
    );
  }
  // Read after the wait, so that what a person is shown is the plan of now.
  const plan = getPlan(key, planId);
  if (!plan || plan.archivedAt !== null) {
    return refuse('no_such_plan', 'This plan does not exist, or is off sale.');
  }
  if (!currentPrice(planId, 'live', at.accountId)) return NO_LIVE_PRICE;
  if (payers.length === 0) {
    return refuse('nobody_to_move', 'Nobody pays an earlier price of this plan.');
  }
  return { plan, accountId: at.accountId, payers };
}
const NO_LIVE_PRICE = refuse(
  'plan_not_in_stripe',
  'The plan has no price in the live account yet.',
);

async function moveSubscribers(
  project: Project,
  key: ProjectKey,
  actor: PlanActor,
  planId: string,
  reason: string | null,
  now: () => number,
): Promise<PlanResult> {
  if (actor.kind === 'person') {
    const opened = openAccount(key, 'live');
    if (!opened.ok) return refuse('stripe_not_connected', opened.reason);
    const price = currentPrice(planId, 'live', opened.account.accountId);
    if (!price) return NO_LIVE_PRICE;
    return refuse(
      'move_in_stripe',
      `Agent Hub cannot move subscribers: its key may only read subscriptions. Open each subscription in the Stripe Dashboard and change its price to ${price.priceId} (${planPriceText(price)}). ${NOTICE}`,
    );
  }
  const movers = await findMovers(key, planId);
  return isRefusal(movers) ? movers : askToMove(project, key, actor, movers, reason, now());
}

function askToMove(
  project: Project,
  key: ProjectKey,
  actor: PlanActor,
  movers: Movers,
  reason: string | null,
  now: number,
): PlanResult {
  const { plan, payers } = movers;
  const after = plan.values;
  const wanted: Wanted = { planId: plan.id, plan, kind: 'move_subscribers', after, broken: [] };
  const made = store(key, actor, wanted, reason, false, now, movers);
  if ('ok' in made) return made;
  const paid = payers.map((p) => `${p.subscribers} at ${planPriceText(p)}`).join(', ');
  ask(
    project,
    made,
    [],
    `This would move existing subscribers to another price: ${paid}. They would pay ${planPriceText(after)}. Agent Hub's key may only read subscriptions, so allowing this moves nobody yet: you do it in Stripe, and the Payments page says how. ${NOTICE}`,
  );
  return { ok: true, waiting: true };
}

const inWords = (payers: Payers[] | null): string =>
  JSON.stringify((payers ?? []).map((p) => `${p.priceId} ${p.subscribers}`).sort());

/** A person allowed a move. It stands only for the account and the numbers they were shown. */
async function settleAllowedMove(project: Project, c: PlanChange, now: () => number) {
  const movers = await findMovers(c, c.planId);
  if (isRefusal(movers)) {
    const again = ['stripe_no_answer', 'stripe_account_changed'].includes(movers.code);
    const detail = again
      ? 'Agent Hub counts once more who this is about, and Stripe has not answered yet.'
      : `Nobody is to be moved. ${movers.message}`;
    const retryAt = again ? now() + RETRY_MS : 0;
    movePlanChange(c.id, 'pending', again ? 'pending' : 'failed', { detail, retryAt }, now());
    return;
  }
  if (movers.accountId === c.accountId && inWords(movers.payers) === inWords(c.askedAbout)) {
    const detail = `Move them in the Stripe Dashboard: open each subscription to an earlier price and change it to ${planPriceText(movers.plan.values)}. ${NOTICE} Agent Hub counts them again every hour.`;
    movePlanChange(c.id, 'pending', 'allowed', { detail }, now());
    return;
  }
  const detail = `${movers.accountId === c.accountId ? 'The number of people this is about' : 'The Stripe account'} changed after this was asked, so the answer does not count. A new request has the numbers of now.`;
  // Withdrawn meanwhile.
  if (!movePlanChange(c.id, 'pending', 'failed', { detail }, now())) return;
  const actor = { kind: c.byKind, name: c.byName, userId: c.byUser };
  askToMove(project, c, actor, movers, c.reason, now());
}

// Asking a person

const VERBS: Record<PlanChangeKind, string> = {
  create: 'add the plan',
  price: 'change the price of the plan',
  details: 'change the plan',
  limits: 'change the limits of the plan',
  archive: 'take off sale the plan',
  move_subscribers: 'move existing subscribers of the plan',
};

const WHAT_FOLLOWS: Partial<Record<PlanChangeKind, string>> = {
  create: 'Agent Hub creates it in Stripe, and the app sells it after its next deploy.',
  price:
    'It applies to new subscribers, once the app is deployed again. Existing subscribers keep the price they have.',
  details: 'It applies to new subscribers, once the app is deployed again.',
  archive: 'Existing subscribers keep it. New customers can no longer choose it.',
};

function ask(project: Project, c: PlanChange, broken: string[], about?: string): void {
  const why =
    c.kind !== 'price'
      ? ''
      : broken.length > 0
        ? `It is outside the limits you set. ${broken.join(' ')}`
        : limitsAreSet(c.before!)
          ? ''
          : 'You have not set all limits for this plan, so every price change by an agent asks you.';
  const request = {
    action: VERBS[c.kind],
    target: `"${(c.before ?? c.after).name}" of ${project.name}${
      c.kind === 'price' ? ` to ${planPriceText(c.after)}` : ''
    }`,
    evidence: [
      `${planChangeText(c.kind, c.before, c.after)}.`,
      `Reason: ${c.reason}`,
      why,
      about ?? WHAT_FOLLOWS[c.kind],
    ]
      .filter(Boolean)
      .join(' '),
    askedBy: c.byName,
    waiting: waitingFor(c.id),
    route: `#/project-settings${encodeURIComponent(`:${project.id}:billing`)}`,
    orgId: c.orgId,
  };
  try {
    // Not a choice of the project: past the limits it always needs a person.
    if (!requirePersonFor(project, PLAN_CHANGE, request).required) {
      askPerson(project, PLAN_CHANGE, request);
    }
  } catch (err) {
    movePlanChange(c.id, 'waiting', 'failed', { detail: 'Nobody could be asked.' });
    throw err;
  }
}

function refusedBecause(approval: ApprovalRequest): string {
  return approval.resolution === 'timeout'
    ? 'Nobody answered within 24 hours, so it was not done.'
    : approval.status === 'cancelled'
      ? 'The request was withdrawn.'
      : 'A person said no.';
}
const NOT_PASSED_ON = 'Agent Hub could not pass on the answer, so the plan was not changed.';

/** Hear what people answer. Call it once at boot. */
export function initPlanChangeApproval(deps: {
  findProject: (id: string) => Project | null;
}): () => void {
  const carryOn = (c: PlanChange) =>
    stayInOrg(async () => {
      await applyPlanChange(c.id);
      const project = deps.findProject(c.projectId);
      if (project?.autonomy) await reconcilePlans(project, c);
    });
  onAllowedMove(async (c, now) => {
    const project = deps.findProject(c.projectId);
    if (project?.autonomy) await settleAllowedMove(project, c, now);
  });
  return registerWaitingWork(PLAN_CHANGE_WAITING_TYPE, {
    tell: (approval) => {
      const c = getPlanChange(approval.waiting!.ref);
      // Withdrawn meanwhile, or its project is gone.
      if (c?.state !== 'waiting') return true;
      if (approval.status !== 'allowed') {
        const keeps =
          c.kind === 'move_subscribers' ? ' Existing subscribers keep their price.' : '';
        movePlanChange(c.id, 'waiting', 'denied', { detail: refusedBecause(approval) + keeps });
        return true;
      }
      const allowedBy = approval.resolvedBy;
      // Done by the reconciler as well, should the Hub stop here.
      movePlanChange(c.id, 'waiting', 'pending', { allowedBy });
      void carryOn(c).catch((err: unknown) =>
        console.error(`[plans] ${c.projectId}: change ${c.id} goes on later:`, err),
      );
      return true;
    },
    end: (approval) => {
      const c = getPlanChange(approval.waiting!.ref);
      if (!c) return null;
      const how =
        approval.status === 'allowed'
          ? NOT_PASSED_ON
          : `${refusedBecause(approval)} The plan was not changed.`;
      if (c.state === 'waiting' && movePlanChange(c.id, 'waiting', 'failed', { detail: how })) {
        return how;
      }
      // A second try after the notice failed.
      return c.state === 'failed' && c.detail === how ? how : null;
    },
  });
}

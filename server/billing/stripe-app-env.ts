/**
 * How the app key reaches an environment.
 *
 * Production: a build gets placeholders, because builds run code agents wrote on the CI
 * fleet. The live app key is put in when a production host takes the start job, like the
 * database password and the mail token. It is in no secret store, so nothing can copy it
 * to another environment or show it in settings.
 *
 * Pull request and QA environments get the sandbox's app key, set after every other
 * variable, and lose anything that looks like a live Stripe key, wherever they copied it
 * from. A session, its preview and a worker get neither. The Hub key is given to nobody.
 */
import { createHmac } from 'node:crypto';
import { getActiveOrgId } from '../orgs.js';
import type { ProductionAppPlan } from '../preview/production-app-plan.js';
import type { ProjectKey } from '../preview/production-domains-store.js';
import {
  loadPlan,
  loadRedactionValues,
  type ProductionInstance,
} from '../preview/production-environment-store.js';
import type { Project } from '../types.js';
import {
  getStripeConnection,
  notedAppKeySince,
  readStripeKeys,
  saveAppKeyGiven,
} from './stripe-connection-store.js';
import type { StripeMode } from '../../shared/utils/billingConnection.js';

/** The restricted app key. */
export const STRIPE_SECRET_KEY = 'STRIPE_SECRET_KEY';
/** Empty while none is stored. */
export const STRIPE_WEBHOOK_SECRET = 'STRIPE_WEBHOOK_SECRET';
/**
 * `on` when the app has to ask for Managed Payments in each checkout, else `off`. Short,
 * because a longer word would be masked wherever an environment's log has it.
 */
export const STRIPE_MANAGED_PAYMENTS = 'STRIPE_MANAGED_PAYMENTS';

const KEY_PLACEHOLDER = 'agent-hub-stripe-app-key';
const WEBHOOK_PLACEHOLDER = 'agent-hub-stripe-webhook-secret';

/**
 * What events in a test environment are signed with when nobody stored a secret for the
 * sandbox: Stripe sends none there, and Agent Hub's billing check signs its own. It follows
 * from the sandbox's app key, which the environment has as well, and opens nothing at Stripe.
 */
const ownSandboxSecret = (appKey: string): string =>
  `whsec_${createHmac('sha256', appKey).update('agent-hub billing check').digest('hex')}`;

const onOff = (on: boolean): string => (on ? 'on' : 'off');

const takesKey = (plan: ProductionAppPlan): boolean =>
  plan.services.some((s) => Object.values(s.env).some((v) => v.includes(KEY_PLACEHOLDER)));

const LIVE_KEY = /(?:sk|rk)_(?:org_)?live_/;
const SANDBOX_KEY = /(?:sk|rk)_(?:org_)?test_/;

const without = (env: Readonly<Record<string, string>>, drop: (value: string) => boolean) =>
  Object.fromEntries(Object.entries(env).filter(([, value]) => !drop(value)));

/** What an app is given. Null without a connection. */
function appSecrets(key: ProjectKey, mode: StripeMode) {
  const c = getStripeConnection(key, mode);
  const keys = c && readStripeKeys(key, mode);
  if (!c || !keys) return null;
  // A key someone widened since could move money, so no app is started with it.
  const unsafe = c.problems.some((p) => p.key === 'app' && p.what === 'forbidden');
  return { app: unsafe ? '' : keys.app, webhook: keys.webhook ?? '', managed: c.managedExpected };
}

const sandboxSecretOf = ({ app, webhook }: { app: string; webhook: string }): string =>
  webhook || (app && ownSandboxSecret(app));

/**
 * What the events of a test environment are signed with. Null while such an environment
 * could not start a checkout. For the billing check alone.
 */
export function sandboxWebhookSecret(key: ProjectKey): string | null {
  const sandbox = appSecrets(key, 'sandbox');
  return sandbox?.app ? sandboxSecretOf(sandbox) : null;
}

/** The variables of a production build: never a key, and nothing of a sandbox. */
export function withStripePlaceholders(
  key: ProjectKey,
  env: Readonly<Record<string, string>>,
): Record<string, string> {
  const rest = without(env, (v) => SANDBOX_KEY.test(v));
  const live = getStripeConnection(key, 'live');
  return live
    ? {
        ...rest,
        [STRIPE_SECRET_KEY]: KEY_PLACEHOLDER,
        [STRIPE_WEBHOOK_SECRET]: WEBHOOK_PLACEHOLDER,
        [STRIPE_MANAGED_PAYMENTS]: onOff(live.managedExpected),
      }
    : rest;
}

/**
 * The plan with the live app key in it. Only for the production host that takes the start
 * job. After a disconnect the app gets an empty value, so it starts and cannot charge.
 */
export function withStripeKeys(key: ProjectKey, plan: ProductionAppPlan): ProductionAppPlan {
  const live = appSecrets(key, 'live');
  return {
    ...plan,
    services: plan.services.map((s) => ({
      ...s,
      env: Object.fromEntries(
        Object.entries(s.env).map(([name, value]) => [
          name,
          value
            .replaceAll(KEY_PLACEHOLDER, () => live?.app ?? '')
            .replaceAll(WEBHOOK_PLACEHOLDER, () => live?.webhook ?? ''),
        ]),
      ),
    })),
  };
}

/**
 * Remember which app key an instance is started with, when `plan` takes one. Call it with
 * the plan {@link withStripeKeys} gets, at the same moment.
 */
export function noteAppKeyGiven(
  key: ProjectKey,
  instanceId: string,
  plan: ProductionAppPlan,
  now: number,
): void {
  const app = takesKey(plan) && appSecrets(key, 'live')?.app;
  if (app) saveAppKeyGiven(key, instanceId, app, now);
}

/**
 * Since when an instance has the live app key that is connected now, or null when it has
 * another or that cannot be shown.
 *
 * One that was started before keys were noted is told by the secrets it was given, which
 * are kept to mask its output. That list grows with each start and begins with that of the
 * version it was copied from, so the key being in it is not enough: it has to be the only
 * Stripe key there, or the instance was made after the key was entered.
 */
export function appKeySince(instance: ProductionInstance): number | null {
  const noted = notedAppKeySince(instance, 'live', instance.id);
  if (noted !== undefined) return noted;
  try {
    const live = getStripeConnection(instance, 'live');
    const keys = live && readStripeKeys(instance, 'live');
    if (!keys || !takesKey(loadPlan(instance.id))) return null;
    const given = new Set(loadRedactionValues(instance.id).filter((v) => LIVE_KEY.test(v)));
    if (!given.has(keys.app)) return null;
    return given.size === 1 || instance.createdAt > live.connectedAt ? instance.createdAt : null;
  } catch {
    return null;
  }
}

/** What must be masked in anything the production app prints. */
export function stripeSecretsToMask(key: ProjectKey): string[] {
  const keys = readStripeKeys(key, 'live');
  return keys ? [keys.app, ...(keys.webhook ? [keys.webhook] : [])] : [];
}

/**
 * The variables of a pull request or QA environment. Those of a project created without
 * the self-running option are returned as they are.
 */
export function withTestStripe(
  project: Pick<Project, 'id' | 'autonomy'>,
  env: Record<string, string>,
  orgId: () => string = getActiveOrgId,
): Record<string, string> {
  if (!project.autonomy) return env;
  const key = { orgId: orgId(), projectId: project.id };
  const liveWebhook = readStripeKeys(key, 'live')?.webhook;
  const rest = without(env, (v) => LIVE_KEY.test(v) || (!!liveWebhook && v.includes(liveWebhook)));
  const sandbox = appSecrets(key, 'sandbox');
  return sandbox
    ? {
        ...rest,
        [STRIPE_SECRET_KEY]: sandbox.app,
        [STRIPE_WEBHOOK_SECRET]: sandboxSecretOf(sandbox),
        [STRIPE_MANAGED_PAYMENTS]: onOff(sandbox.managed),
      }
    : rest;
}

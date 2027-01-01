/**
 * Masks secrets in what a production app, its build or its host says.
 *
 * An instance keeps the values it was started with after somebody rotated or deleted
 * them in the settings, and "start the last version again" brings them back. So each
 * one has an encrypted list of the secrets it was given, which grows with every job that
 * is handed out for it and goes away with its logs. Text is masked with that list and
 * with what is stored now.
 *
 * {@link redactProductionOutput} is for everything that leaves an instance: logs, a line
 * of a live stream, error messages.
 */
import { loadEnvironmentRedactValues } from '../deploy/deployment-env-secrets-store.js';
import { createSecretRedactor } from '../deploy/secret-redaction.js';
import { openOrgDatabases, type OrgDatabase } from '../org-databases.js';
import { runInOrg } from '../org-context.js';
import { getActiveOrgId, getOrgsDb } from '../orgs.js';
import { stripeSecretsToMask } from '../billing/stripe-app-env.js';
import { databaseSecretsToMask } from './production-database.js';
import { mailSecretsToMask } from './production-email.js';
import {
  getInstance,
  hasRedactionValues,
  listInstancesWithoutRedaction,
  loadPlan,
  loadRedactionValues,
  patchInstance,
  saveRedactionValues,
  type ProductionInstance,
} from './production-environment-store.js';

export type RedactedInstance = Pick<ProductionInstance, 'id' | 'orgId' | 'projectId'>;

export interface RedactionDeps {
  /** Values stored for the project's production environment now. */
  currentValues?: (projectId: string) => string[];
  orgs?: () => OrgDatabase[];
}

const PRODUCTION = 'production';

/**
 * The secrets an instance was given. For one from before they were recorded, every
 * variable in its plan: which of them were secret is not known any more.
 */
function givenValues(id: string): string[] {
  if (hasRedactionValues(id)) return loadRedactionValues(id);
  return getInstance(id)?.hasPlan ? loadPlan(id).services.flatMap((s) => Object.values(s.env)) : [];
}

/** Record secrets before a job that holds them is handed out. */
export function noteSecretsGiven(id: string, values: readonly string[]): void {
  const known = hasRedactionValues(id) ? loadRedactionValues(id) : null;
  if (known && values.every((v) => known.includes(v))) return;
  saveRedactionValues(id, [...new Set([...(known ?? givenValues(id)), ...values])]);
}

/** The app's database password, mail access and Stripe key, which its plan does not hold. */
export const hostedSecretsOf = (i: RedactedInstance): string[] => [
  ...databaseSecretsToMask(i.orgId, i.projectId),
  ...mailSecretsToMask(i),
  ...stripeSecretsToMask(i),
];

function inOrgOf<T>(i: RedactedInstance, deps: RedactionDeps, fn: () => T): T {
  if (getActiveOrgId() === i.orgId) return fn();
  const org = (deps.orgs ?? openOrgDatabases)().find((o) => o.orgId === i.orgId);
  if (!org?.handle) throw new Error("the organization's database cannot be opened");
  return runInOrg({ orgId: i.orgId, handle: org.handle }, fn);
}

/** Masks whole lines of what an instance prints. Throws when its secrets cannot be read. */
export function productionRedactor(
  i: RedactedInstance,
  deps: RedactionDeps = {},
): (text: string) => string {
  const instance = getInstance(i.id);
  // Its list went with its logs, so nothing it still says can be masked.
  if (!instance || instance.purge) throw new Error('the app was removed');
  const current =
    deps.currentValues ?? ((projectId) => loadEnvironmentRedactValues(projectId, PRODUCTION));
  const redact = createSecretRedactor([
    ...givenValues(i.id),
    ...inOrgOf(i, deps, () => current(i.projectId)),
    ...hostedSecretsOf(i),
  ]);
  return (text) => text.split('\n').map(redact).join('\n');
}

/**
 * `text`, one line or many, without the secrets of this instance. When they cannot be
 * read the text is withheld. Works in any organization's context.
 */
export function redactProductionOutput(
  i: RedactedInstance,
  text: string,
  deps: RedactionDeps = {},
): string {
  try {
    return productionRedactor(i, deps)(text);
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    return `The output is withheld, because the secrets to mask in it cannot be read: ${why}`;
  }
}

/**
 * Mask what was stored of instances from before their secrets were recorded, once each.
 * One whose secrets cannot be read is left as it is, and reported.
 */
export function maskEarlierInstances(deps: RedactionDeps, log: (message: string) => void): void {
  const current =
    deps.currentValues ?? ((projectId) => loadEnvironmentRedactValues(projectId, PRODUCTION));
  for (const i of listInstancesWithoutRedaction()) {
    try {
      const values = [...inOrgOf(i, deps, () => current(i.projectId)), ...hostedSecretsOf(i)];
      getOrgsDb().transaction(() => {
        noteSecretsGiven(i.id, values);
        const redact = createSecretRedactor(loadRedactionValues(i.id));
        const mask = (text: string | null) => text && text.split('\n').map(redact).join('\n');
        patchInstance(
          i.id,
          {
            ...{ logs: mask(i.logs), detail: mask(i.detail) },
            ...{ reportedDetail: mask(i.reportedDetail), checkError: mask(i.checkError) },
          },
          i.updatedAt,
        );
      })();
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      log(`${i.projectId} ${i.id}: its stored output could not be masked again: ${why}`);
    }
  }
}

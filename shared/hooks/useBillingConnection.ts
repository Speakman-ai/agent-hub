import { useEffect, useState } from 'react';
import {
  STRIPE_ACCOUNT_SHARED,
  STRIPE_ACCOUNT_UNKNOWN,
  type BillingConnectionResponse,
  type ConnectRefusal,
  type ConnectStripeInput,
  type StripeMode,
} from '../utils/billingConnection.js';
import { useLoaded, useSave, type ListedProject } from './useProjectAutonomy.js';

/** The API calls of one client. Must keep its identity between renders. */
export interface BillingConnectionSource {
  get: (projectId: string) => Promise<BillingConnectionResponse>;
  connect: (projectId: string, mode: StripeMode, input: ConnectStripeInput) => Promise<unknown>;
  saveWebhook: (projectId: string, mode: StripeMode, secret: string | null) => Promise<unknown>;
  disconnect: (projectId: string, mode: StripeMode) => Promise<unknown>;
  check: (projectId: string) => Promise<unknown>;
}

/** The calls both clients' `api` objects have. Call it once per module. */
export function billingConnectionSourceFrom(api: {
  getBillingConnection: BillingConnectionSource['get'];
  connectStripe: BillingConnectionSource['connect'];
  saveStripeWebhookSecret: BillingConnectionSource['saveWebhook'];
  disconnectStripe: BillingConnectionSource['disconnect'];
  checkBillingConnection: BillingConnectionSource['check'];
}): BillingConnectionSource {
  return {
    get: (projectId) => api.getBillingConnection(projectId),
    connect: (projectId, mode, input) => api.connectStripe(projectId, mode, input),
    saveWebhook: (projectId, mode, secret) => api.saveStripeWebhookSecret(projectId, mode, secret),
    disconnect: (projectId, mode) => api.disconnectStripe(projectId, mode),
    check: (projectId) => api.checkBillingConnection(projectId),
  };
}

/**
 * The Payments settings, the same on web and mobile. Loads nothing for a project created
 * without the self-running option.
 */
export function useBillingConnection(
  source: BillingConnectionSource,
  project: ListedProject | null | undefined,
  revision: unknown,
) {
  const { projectId, data, failed, reload } = useLoaded(source.get, project, revision);
  const { busy, problem, save } = useSave(reload, undefined);
  /** The part of the page the last change was about, where its problem belongs. */
  const [about, setAbout] = useState<StripeMode | null>(null);
  const [refusal, setRefusal] = useState<ConnectRefusal | null>(null);
  const change = (mode: StripeMode | null, work: () => Promise<unknown>) => {
    setAbout(mode);
    setRefusal(null);
    return save(work);
  };
  return {
    data,
    failed,
    reload,
    busy,
    problemOf: (mode: StripeMode | null) =>
      about !== mode || !problem ? null : (refusal?.error ?? problem),
    refusalOf: (mode: StripeMode) => (about === mode ? refusal : null),
    /** The buttons are off: someone who may not change it, or a change is under way. */
    locked: busy || !data?.canChange,
    connect: (mode: StripeMode, input: ConnectStripeInput) =>
      change(mode, async () => {
        try {
          await source.connect(projectId!, mode, input);
        } catch (err) {
          setRefusal((err as { body?: ConnectRefusal | null }).body ?? null);
          throw err;
        }
      }),
    saveWebhook: (mode: StripeMode, secret: string) =>
      change(mode, () => source.saveWebhook(projectId!, mode, secret)),
    disconnect: (mode: StripeMode) => change(mode, () => source.disconnect(projectId!, mode)),
    check: () => change(null, () => source.check(projectId!)),
  };
}

const EMPTY = {
  ...{ hubKey: '', appKey: '', webhookSecret: '', accountId: '' },
  ...{ levelsConfirmed: false, managedPayments: false },
};
export type StripeFormValues = typeof EMPTY;

/** What is typed into the form of one mode. The keys are dropped once they are saved. */
export function useStripeForm(
  mode: StripeMode,
  refusal: ConnectRefusal | null,
  connect: (mode: StripeMode, input: ConnectStripeInput) => Promise<boolean>,
  onDone: () => void,
) {
  const [values, setValues] = useState(EMPTY);
  const [asksAccount, setAsksAccount] = useState(false);
  useEffect(() => {
    if (refusal?.code === STRIPE_ACCOUNT_UNKNOWN) setAsksAccount(true);
  }, [refusal]);
  const sharedWith = refusal?.code === STRIPE_ACCOUNT_SHARED ? refusal.sharedWith : undefined;
  const submit = async (confirmSharedWith?: string[]) => {
    const { webhookSecret, accountId, ...rest } = values;
    const saved = await connect(mode, {
      ...rest,
      ...(webhookSecret.trim() && { webhookSecret }),
      ...(asksAccount && accountId.trim() && { accountId }),
      ...(confirmSharedWith && { confirmSharedWith }),
    });
    if (!saved) return;
    setValues(EMPTY);
    onDone();
  };
  return {
    values,
    set: (patch: Partial<StripeFormValues>) => setValues((v) => ({ ...v, ...patch })),
    asksAccount,
    ready: !!values.hubKey.trim() && !!values.appKey.trim(),
    submit: () => submit(),
    /** There while the account is used by other projects: the person's word for sharing it. */
    confirmShared: sharedWith ? () => submit(sharedWith.map((p) => p.id)) : null,
  };
}

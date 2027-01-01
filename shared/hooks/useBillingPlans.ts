import { useState } from 'react';
import {
  PLANS_COPY,
  planForm,
  planInputOf,
  type BillingPlansResponse,
  type PlanCommand,
  type PlanForm,
  type PlanWire,
} from '../utils/billingPlans.js';
import { useLoaded, useSave, type ListedProject } from './useProjectAutonomy.js';

/** The API calls of one client. Must keep its identity between renders. */
export interface BillingPlansSource {
  get: (projectId: string) => Promise<BillingPlansResponse>;
  change: (projectId: string, command: PlanCommand) => Promise<unknown>;
}

/** The calls both clients' `api` objects have. Call it once per module. */
export const billingPlansSourceFrom = (api: {
  getBillingPlans: BillingPlansSource['get'];
  changeBillingPlans: BillingPlansSource['change'];
}): BillingPlansSource => ({
  get: (projectId) => api.getBillingPlans(projectId),
  change: (projectId, command) => api.changeBillingPlans(projectId, command),
});

/**
 * The plans of a project, the same on web and mobile. Loads nothing for a project created
 * without the self-running option. `onChanged` is told after every try, also one that was
 * refused: the first write shows whether the Hub key may write.
 */
export function useBillingPlans(
  source: BillingPlansSource,
  project: ListedProject | null | undefined,
  revision: unknown,
  onChanged: () => unknown,
) {
  const { projectId, data, failed, reload } = useLoaded(source.get, project, revision);
  const { busy, problem, save } = useSave(reload, undefined);
  const [refusal, setRefusal] = useState<string | null>(null);
  return {
    data,
    failed,
    reload,
    busy,
    problem: problem ? (refusal ?? problem) : null,
    locked: busy || !data?.canChange,
    change: (command: PlanCommand): Promise<boolean> => {
      setRefusal(null);
      return save(async () => {
        try {
          await source.change(projectId!, command);
        } catch (err) {
          setRefusal((err as { body?: { error?: string } | null }).body?.error ?? null);
          void reload();
          throw err;
        } finally {
          void onChanged();
        }
      });
    },
  };
}
export type BillingPlansState = ReturnType<typeof useBillingPlans>;

/** What is typed about one plan, or about a new one. */
export function usePlanForm(
  plan: PlanWire | null,
  change: BillingPlansState['change'],
  onDone: () => void,
) {
  const [form, setForm] = useState<PlanForm>(() => planForm(plan?.values ?? null));
  const [wrong, setWrong] = useState<string | null>(null);
  return {
    form,
    wrong,
    set: (patch: Partial<PlanForm>) => setForm((f) => ({ ...f, ...patch })),
    submit: async () => {
      const input = planInputOf(form);
      setWrong(input ? null : PLANS_COPY.notANumber);
      if (!input) return;
      const reason = form.reason.trim();
      const saved = await change({
        ...{ action: 'save', plan: input },
        ...(plan && { planId: plan.id }),
        ...(reason && { reason }),
      });
      if (saved) onDone();
    },
  };
}

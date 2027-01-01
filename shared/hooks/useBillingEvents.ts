import { useEffect, useState } from 'react';
import { useLoaded, useSave, type ListedProject } from './useProjectAutonomy.js';
import {
  BILLING_RATE_KINDS,
  parseRateLevel,
  type BillingEventsWire,
  type BillingRateKind,
} from '../utils/billingEvents.js';

export type RateLevels = Record<BillingRateKind, number>;

/** The API calls of one client. Must keep its identity between renders. */
export interface BillingEventsSource {
  getBillingEvents: (projectId: string) => Promise<BillingEventsWire>;
  saveBillingLevels: (projectId: string, levels: RateLevels) => Promise<unknown>;
}

/** The list and the two levels, the same on web and mobile. Asks nothing of an ordinary project. */
export function useBillingEvents(
  source: BillingEventsSource,
  project: ListedProject | null | undefined,
  revision: unknown,
) {
  const { projectId, data, failed, reload } = useLoaded(source.getBillingEvents, project, revision);
  const { busy, problem, save } = useSave(reload, undefined);
  const stored = BILLING_RATE_KINDS.map((kind) =>
    String(data?.rates.find((r) => r.kind === kind)?.level ?? ''),
  );
  const [typed, setTyped] = useState(stored);
  // A refresh brings the same levels back, so it never undoes what is being typed.
  useEffect(() => setTyped(stored), [projectId, ...stored]);

  const parsed = typed.map(parseRateLevel);
  const error = parsed.find((p): p is { error: string } => 'error' in p)?.error ?? null;
  return {
    data,
    failed,
    reload,
    levelText: (kind: BillingRateKind) => typed[BILLING_RATE_KINDS.indexOf(kind)]!,
    setLevelText: (kind: BillingRateKind, text: string) =>
      setTyped((all) => all.map((t, i) => (BILLING_RATE_KINDS[i] === kind ? text : t))),
    changed: typed.some((t, i) => t.trim() !== stored[i]),
    locked: busy || !data?.canChange,
    problem: error ?? problem,
    saveLevels: async () => {
      if (error) return;
      const values = parsed.map((p) => (p as { value: number }).value);
      await save(() =>
        source.saveBillingLevels(projectId!, {
          dispute_rate: values[0]!,
          refund_rate: values[1]!,
        }),
      );
    },
  };
}

import { useCallback, useEffect, useRef, useState } from 'react';
import { PRODUCTION_POLL_MS } from '../utils/productionEnvironment.js';
import {
  PRODUCTION_DEPLOYS_SHOWN,
  productionDeployDuration,
  productionDeployNotes,
  productionDeployOutcome,
  productionDeployRange,
  type ProductionDeploymentLike,
} from '../utils/productionDeploy.js';

export interface ProductionDeployRow extends ProductionDeploymentLike {
  id: string;
  error?: string | null;
  created_at?: string | null;
}

export interface ProductionDeployStep {
  id: string;
  name: string;
  status: string;
  error?: string | null;
}

/** The API calls of one client. Must keep its identity between renders. */
export interface ProductionDeploysSource {
  listDeployments: (
    projectId: string,
    query: { environment: string; limit: number },
  ) => Promise<{ deployments: ProductionDeployRow[] }>;
  getDeployment: (projectId: string, id: string) => Promise<{ steps: ProductionDeployStep[] }>;
  triggerDeployment: (
    projectId: string,
    environment: string,
    body: { ref: string },
  ) => Promise<unknown>;
  approveDeployment: (projectId: string, id: string) => Promise<unknown>;
}

const text = (err: unknown, fallback: string): string =>
  err instanceof Error && err.message ? err.message : fallback;

/** The deploys of a production app, the same on web and mobile. `visible`: someone looks. */
export function useProductionDeploys(
  source: ProductionDeploysSource,
  projectId: string,
  visible: () => boolean,
) {
  const [rows, setRows] = useState<ProductionDeployRow[]>([]);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState<{ id: string; steps: ProductionDeployStep[] } | null>(null);
  const looks = useRef(visible);
  looks.current = visible;
  // Only the answer to the newest request is shown.
  const latest = useRef(0);

  const load = useCallback(async () => {
    const seq = ++latest.current;
    try {
      const { deployments } = await source.listDeployments(projectId, {
        environment: 'production',
        limit: PRODUCTION_DEPLOYS_SHOWN,
      });
      // The project can have had a production environment with steps of its own before.
      if (seq === latest.current) setRows(deployments.filter((d) => d.release));
    } catch (err) {
      if (seq === latest.current) setProblem(text(err, 'Failed to load the deploys'));
    }
  }, [projectId, source]);

  useEffect(() => {
    const requests = latest;
    setRows([]);
    setOpen(null);
    setProblem(null);
    void load();
    const timer = setInterval(() => {
      if (looks.current()) void load();
    }, PRODUCTION_POLL_MS);
    return () => {
      requests.current++;
      clearInterval(timer);
    };
  }, [load]);

  const act = async (run: () => Promise<unknown>): Promise<void> => {
    setBusy(true);
    setProblem(null);
    try {
      await run();
    } catch (err) {
      setProblem(text(err, 'That did not work'));
    }
    await load();
    setBusy(false);
  };

  return {
    rows: rows.map((d) => ({
      id: d.id,
      range: productionDeployRange(d),
      outcome: productionDeployOutcome(d),
      duration: productionDeployDuration(d),
      startedAt: d.started_at ?? d.created_at ?? null,
      switchedBack: d.release?.kind === 'switch_back',
      waits: d.status === 'awaiting_approval',
      error: d.error ?? null,
      notes: productionDeployNotes(d),
      steps: open?.id === d.id ? open.steps : null,
    })),
    problem,
    busy,
    underWay: rows.some(
      (d) =>
        ['pending', 'awaiting_approval', 'running'].includes(d.status ?? '') ||
        d.health?.state === 'checking',
    ),
    deployLatest: () =>
      act(() => source.triggerDeployment(projectId, 'production', { ref: 'HEAD' })),
    approve: (id: string) => act(() => source.approveDeployment(projectId, id)),
    toggleSteps: async (id: string): Promise<void> => {
      if (open?.id === id) return setOpen(null);
      try {
        setOpen({ id, steps: (await source.getDeployment(projectId, id)).steps });
      } catch (err) {
        setProblem(text(err, 'Failed to load the steps'));
      }
    },
  };
}

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  alwaysAskAfter,
  capText,
  parseCap,
  parseCaps,
  type AlwaysAskKindWire,
  type AutonomyPatch,
  type AutonomyStateWire,
} from '../utils/projectAutonomySettings.js';
import { hasModelSpendCap } from '../utils/projectAutonomy.js';

/** Spend moves, and a day ends, without an event. */
export const AUTONOMY_REFRESH_MS = 60_000;

/** The API calls of one client. Must keep its identity between renders. */
export interface AutonomySource {
  get: (projectId: string) => Promise<AutonomyStateWire>;
  alwaysAsk: (projectId: string) => Promise<{ alwaysAsk: AlwaysAskKindWire[] }>;
  update: (projectId: string, patch: AutonomyPatch) => Promise<unknown>;
  pause: (projectId: string, reason?: string) => Promise<unknown>;
  resume: (projectId: string) => Promise<unknown>;
  takeOver: (projectId: string) => Promise<unknown>;
}

/** The calls both clients' `api` objects have. */
interface AutonomyApi {
  getProjectAutonomy: AutonomySource['get'];
  getProjectAlwaysAsk: AutonomySource['alwaysAsk'];
  updateProject: (projectId: string, data: Record<string, unknown>) => Promise<unknown>;
  pauseProject: AutonomySource['pause'];
  resumeProject: AutonomySource['resume'];
  takeOverProject: AutonomySource['takeOver'];
}

/** Call it once per module: the hooks load again for a new source. */
export function autonomySourceFrom(api: AutonomyApi): AutonomySource {
  return {
    get: (projectId) => api.getProjectAutonomy(projectId),
    alwaysAsk: (projectId) => api.getProjectAlwaysAsk(projectId),
    update: (projectId, autonomy) => api.updateProject(projectId, { autonomy }),
    pause: (projectId, reason) => api.pauseProject(projectId, reason),
    resume: (projectId) => api.resumeProject(projectId),
    takeOver: (projectId) => api.takeOverProject(projectId),
  };
}

/** The project as the clients list it. `autonomy` is there only when it was created with the option. */
export interface ListedProject {
  id: string;
  autonomy?: unknown;
}

const messageOf = (err: unknown) =>
  (err instanceof Error && err.message) || 'The change could not be saved.';

/**
 * Loads for a project created with the option and does nothing for any other.
 * `revision` is the client's project list: the server's `projects_updated`
 * replaces it, which is how a pause made elsewhere arrives.
 */
export function useLoaded<T>(
  load: (projectId: string) => Promise<T>,
  project: ListedProject | null | undefined,
  revision: unknown,
) {
  const projectId = project?.autonomy ? project.id : null;
  const [loaded, setLoaded] = useState<{ projectId: string; data: T } | null>(null);
  const [failed, setFailed] = useState(false);
  const asked = useRef(0);
  const answered = useRef(0);
  const current = useRef(projectId);
  current.current = projectId;

  /** Once it settles, `data` is at least as new as when it was called. */
  const reload = useCallback(async (): Promise<void> => {
    // A save of the project shown before may still ask; its answer is not for this one.
    if (!projectId || current.current !== projectId) return;
    const nth = ++asked.current;
    const newest = () => current.current === projectId && nth > answered.current;
    try {
      const data = await load(projectId);
      if (!newest()) return;
      answered.current = nth;
      setLoaded({ projectId, data });
      setFailed(false);
    } catch {
      if (newest()) setFailed(true);
    }
  }, [load, projectId]);

  useEffect(() => {
    void reload();
  }, [reload, revision]);

  return {
    projectId,
    data: projectId && loaded?.projectId === projectId ? loaded.data : null,
    failed,
    reload,
  };
}

/** `reload` is another function per project, which is what ends a save's say here. */
export function useSave(reload: () => Promise<void>, onSaved: (() => void) | undefined) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  /** The save under way for the project on screen. */
  const running = useRef<object | null>(null);
  const saved = useRef(onSaved);
  saved.current = onSaved;
  useEffect(() => {
    setProblem(null);
    setBusy(false);
    return () => {
      running.current = null;
    };
  }, [reload]);
  /**
   * Resolves to whether it was saved while its project was still shown. A second
   * call while one runs is ignored.
   */
  const save = useCallback(
    async (work: () => Promise<unknown>): Promise<boolean> => {
      if (running.current) return false;
      const own = {};
      running.current = own;
      const shown = () => running.current === own;
      setBusy(true);
      setProblem(null);
      let done = true;
      try {
        await work();
      } catch (err) {
        if (shown()) setProblem(messageOf(err));
        done = false;
      }
      if (shown()) await reload();
      if (done) saved.current?.();
      if (!shown()) return false;
      running.current = null;
      setBusy(false);
      return done;
    },
    [reload],
  );
  return { busy, problem, save };
}

/** The pause state for the top bar. */
export function useProjectAutonomy(
  source: AutonomySource,
  project: ListedProject | null | undefined,
  revision: unknown,
  onSaved?: () => void,
) {
  const { projectId, data: state, reload } = useLoaded(source.get, project, revision);
  const { busy, problem, save } = useSave(reload, onSaved);
  return {
    state,
    reload,
    busy,
    problem,
    pause: () => save(() => source.pause(projectId!)),
    resume: () => save(() => source.resume(projectId!)),
    takeOver: () => save(() => source.takeOver(projectId!)),
  };
}

/** Everything the Autonomy settings show and save, the same on web and mobile. */
export function useAutonomySettings(
  source: AutonomySource,
  project: ListedProject | null | undefined,
  revision: unknown,
  onSaved?: () => void,
) {
  const load = useCallback(
    async (id: string) => {
      const [state, asked] = await Promise.all([source.get(id), source.alwaysAsk(id)]);
      return { state, kinds: asked.alwaysAsk };
    },
    [source],
  );
  const { projectId, data, failed, reload } = useLoaded(load, project, revision);
  const { busy, problem, save } = useSave(reload, onSaved);
  const [daily, setDaily] = useState('');
  const [monthly, setMonthly] = useState('');
  const [total, setTotal] = useState('');
  const [reason, setReason] = useState('');
  const [reviewing, setReviewing] = useState(false);

  const stored = data?.state.autonomy;
  const storedDaily = capText(stored?.modelSpend?.dailyUsd);
  const storedMonthly = capText(stored?.modelSpend?.monthlyUsd);
  const storedTotal = capText(stored?.totalSpend?.monthlyUsd);
  // A refresh brings the same caps back, so it never undoes what is being typed.
  useEffect(() => {
    setDaily(storedDaily);
    setMonthly(storedMonthly);
  }, [projectId, storedDaily, storedMonthly]);
  useEffect(() => {
    setTotal(storedTotal);
  }, [projectId, storedTotal]);
  useEffect(() => {
    setReason('');
    setReviewing(false);
  }, [projectId]);

  const update = (patch: AutonomyPatch) => save(() => source.update(projectId!, patch));
  const parsedTotal = parseCap(total);
  const parsed = parseCaps(daily, monthly, stored?.level ?? 'supervised');

  return {
    state: data?.state ?? null,
    kinds: data?.kinds ?? [],
    failed,
    reload,
    /** Every control is off: someone below Admin, or a save is under way. */
    locked: busy || !data?.state.canChange,
    problem,
    daily,
    setDaily,
    monthly,
    setMonthly,
    capsChanged: daily.trim() !== storedDaily || monthly.trim() !== storedMonthly,
    capsError: 'error' in parsed ? parsed.error : null,
    saveCaps: async () => {
      if ('caps' in parsed) await update({ modelSpend: parsed.caps });
    },
    total,
    setTotal,
    totalChanged: total.trim() !== storedTotal,
    totalError: 'error' in parsedTotal ? parsedTotal.error : null,
    saveTotal: async () => {
      if ('value' in parsedTotal) await update({ totalSpend: { monthlyUsd: parsedTotal.value } });
    },
    setEnabled: (enabled: boolean) => update({ enabled }),
    /** Self-running opens the review first; supervised is saved at once. */
    chooseLevel: async (level: AutonomyPatch['level']) => {
      if (level === stored?.level) setReviewing(false);
      else if (level === 'self_running') setReviewing(true);
      else await update({ level });
    },
    reviewing,
    hasCap: !!stored && hasModelSpendCap(stored),
    cancelReview: () => setReviewing(false),
    confirmSelfRunning: async () => {
      if (await update({ level: 'self_running' })) setReviewing(false);
    },
    setAsks: (kind: string, asks: boolean) =>
      update({ alwaysAsk: alwaysAskAfter(data?.kinds ?? [], kind, asks) }),
    reason,
    setReason,
    pause: async () => {
      if (await save(() => source.pause(projectId!, reason.trim() || undefined))) setReason('');
    },
    resume: () => save(() => source.resume(projectId!)),
    takeOver: () => save(() => source.takeOver(projectId!)),
  };
}

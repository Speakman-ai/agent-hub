import type { QaSetupOffer } from '../utils/qaSetup';

type ReactHooks = {
  useCallback: <T extends (...args: never[]) => unknown>(
    callback: T,
    dependencies: readonly unknown[],
  ) => T;
  useEffect: (effect: () => void | (() => void), dependencies: readonly unknown[]) => void;
  useState: <T>(initialValue: T | (() => T)) => [T, (value: T | ((previous: T) => T)) => void];
  useRef: <T>(initialValue: T) => { current: T };
};

export interface QaSetupOfferOptions {
  projectId: string | null | undefined;
  api: {
    getQaSetupOffer: (projectId: string) => Promise<{ offer: QaSetupOffer }>;
    dismissQaSetupOffer: (projectId: string) => Promise<unknown>;
    startQaSetup: (projectId: string) => Promise<{ sessionId: string; agentId: string }>;
  };
  /** Calls back when the offer of a project may have changed. Returns the unsubscriber. */
  subscribe: (changed: (projectId: string | null) => void) => (() => void) | undefined;
  /** The setup session a person started. */
  onOpenSession: (session: { sessionId: string; agentId: string }) => void;
  /** There is nothing to offer: never was, dismissed, or it could not be read. */
  onNothing?: () => void;
}

/**
 * The offer of "Set up QA" for a newly added project. The server decides; while
 * it does, and when it cannot answer, there is no offer.
 */
// Web and native install different React versions. Use the renderer's own hooks.
export function createUseQaSetupOffer({ useCallback, useEffect, useRef, useState }: ReactHooks) {
  return function useQaSetupOffer(options: QaSetupOfferOptions) {
    const { projectId } = options;
    const [read, setRead] = useState<{ projectId: string; offer: QaSetupOffer } | null>(null);
    const [busyProjects, setBusyProjects] = useState<readonly string[]>([]);
    const [error, setError] = useState<string | null>(null);
    const latestOptions = useRef(options);
    latestOptions.current = options;
    // Only the newest read may write, and none while a person's choice for its
    // project is being sent.
    const newest = useRef(0);
    const acting = useRef(new Map<string, { droppedRead: boolean }>());

    const load = useCallback(async (id: string) => {
      const mine = ++newest.current;
      let offer: QaSetupOffer = null;
      try {
        ({ offer } = await latestOptions.current.api.getQaSetupOffer(id));
      } catch {
        // Shown as no offer.
      }
      if (newest.current !== mine) return;
      const action = acting.current.get(id);
      if (action) {
        action.droppedRead = true;
        return;
      }
      setRead({ projectId: id, offer });
      if (!offer) latestOptions.current.onNothing?.();
    }, []);

    useEffect(() => {
      setError(null);
      // Coming back to a project asks again instead of showing its last answer.
      setRead(null);
      if (!projectId) return;
      void load(projectId);
      const unsubscribe = latestOptions.current.subscribe((changed) => {
        if (changed === projectId) void load(projectId);
      });
      return () => {
        newest.current += 1;
        unsubscribe?.();
      };
    }, [projectId, load]);

    const act = async (work: (id: string) => Promise<() => void>) => {
      if (!projectId || acting.current.has(projectId)) return;
      const action = { droppedRead: false };
      acting.current.set(projectId, action);
      setBusyProjects((ids) => [...ids, projectId]);
      setError(null);
      // The person may have moved to another project, which this must not touch.
      const shown = () => latestOptions.current.projectId === projectId;
      try {
        const done = await work(projectId);
        if (!shown()) return;
        // A read still under way may have been answered before the choice.
        newest.current += 1;
        setRead({ projectId, offer: null });
        done();
      } catch (e) {
        acting.current.delete(projectId);
        if (!shown()) return;
        setError(e instanceof Error ? e.message : String(e));
        if (action.droppedRead) void load(projectId);
      } finally {
        acting.current.delete(projectId);
        setBusyProjects((ids) => ids.filter((id) => id !== projectId));
      }
    };

    return {
      offer: read && read.projectId === projectId ? read.offer : null,
      busy: !!projectId && busyProjects.includes(projectId),
      error,
      start: () =>
        act(async (id) => {
          const session = await latestOptions.current.api.startQaSetup(id);
          return () => latestOptions.current.onOpenSession(session);
        }),
      dismiss: () =>
        act(async (id) => {
          await latestOptions.current.api.dismissQaSetupOffer(id);
          return () => latestOptions.current.onNothing?.();
        }),
    };
  };
}

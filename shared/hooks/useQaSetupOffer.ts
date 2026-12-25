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
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const latestOptions = useRef(options);
    latestOptions.current = options;
    // Only the newest read may write, and none while a person's choice is being sent.
    const newest = useRef(0);
    const acting = useRef(false);

    const load = useCallback(async (id: string) => {
      const mine = ++newest.current;
      let offer: QaSetupOffer = null;
      try {
        ({ offer } = await latestOptions.current.api.getQaSetupOffer(id));
      } catch {
        // Shown as no offer.
      }
      if (newest.current !== mine || acting.current) return;
      setRead({ projectId: id, offer });
      if (!offer) latestOptions.current.onNothing?.();
    }, []);

    useEffect(() => {
      setError(null);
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
      if (!projectId || acting.current) return;
      acting.current = true;
      setBusy(true);
      setError(null);
      try {
        const done = await work(projectId);
        setRead({ projectId, offer: null });
        done();
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        acting.current = false;
        setBusy(false);
      }
    };

    return {
      offer: read && read.projectId === projectId ? read.offer : null,
      busy,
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

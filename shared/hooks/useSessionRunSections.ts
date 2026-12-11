import { subscribeDesktopRunnerStatus } from '../utils/desktopRunSession';
import type { SectionRunner } from '../utils/sessionRunSections';

type Hooks = {
  useState: <T>(initial: T) => [T, (next: T | ((prev: T) => T)) => void];
  useEffect: (effect: () => void | (() => void), deps: readonly unknown[]) => void;
};
type Api = {
  getProjectDesktopRunners(
    projectId: string,
  ): Promise<{ runners: SectionRunner[]; detachedMachineIds?: string[] }>;
  detachProjectMachine(projectId: string, machineId: string): Promise<unknown>;
};
type State = {
  key: string;
  runners: SectionRunner[];
  detachedMachineIds: string[];
  runnerError: string | null;
};

// Inject hooks because the native renderer and web use different React installations.
export function createUseSessionRunSections({ useState, useEffect }: Hooks) {
  return function useSessionRunSections(
    api: Api,
    projectId: string,
    localOnly: boolean,
    scopeKey: string,
    refreshKey: unknown = 0,
  ) {
    const key = `${scopeKey}:${projectId}:${localOnly}`;
    const empty: State = {
      key,
      runners: [],
      detachedMachineIds: [],
      runnerError: localOnly ? null : 'Checking connected machines...',
    };
    const [state, setState] = useState<State>(empty);
    const [detachCount, setDetachCount] = useState(0);
    useEffect(() => {
      let cancelled = false;
      let generation = 0;
      const reload = async () => {
        const ticket = ++generation;
        const [machines] = await Promise.allSettled([
          localOnly
            ? Promise.resolve({ runners: [], detachedMachineIds: [] })
            : api.getProjectDesktopRunners(projectId),
        ]);
        if (cancelled || ticket !== generation) return;
        setState({
          key,
          runners: machines.status === 'fulfilled' ? (machines.value.runners ?? []) : [],
          detachedMachineIds:
            machines.status === 'fulfilled' ? (machines.value.detachedMachineIds ?? []) : [],
          runnerError:
            machines.status === 'rejected'
              ? 'Could not check connected machines. Check your Hub connection.'
              : null,
        });
      };
      void reload();
      const unsubscribe = subscribeDesktopRunnerStatus(() => {
        // Disallow creation against an old connection snapshot while refreshing.
        setState((prev) => ({
          ...prev,
          runners: [],
          runnerError: 'Checking connected machines...',
        }));
        void reload();
      });
      const interval = setInterval(() => void reload(), 30_000);
      return () => {
        cancelled = true;
        unsubscribe();
        clearInterval(interval);
      };
    }, [api, projectId, localOnly, key, refreshKey, detachCount]);
    /** Detaches one of the viewer's machines from the project, then reloads. Rejects with the Hub's reason. */
    const detach = async (machineId: string) => {
      await api.detachProjectMachine(projectId, machineId);
      setState((prev) => ({
        ...prev,
        detachedMachineIds: [...prev.detachedMachineIds, machineId],
      }));
      setDetachCount((n) => n + 1);
    };
    return { ...(state.key === key ? state : empty), detach };
  };
}

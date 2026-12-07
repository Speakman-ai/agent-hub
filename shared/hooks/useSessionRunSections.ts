import { subscribeDesktopRunnerStatus } from '../utils/desktopRunSession';
import type { SectionEpic, SectionRunner } from '../utils/sessionRunSections';

type Hooks = {
  useState: <T>(initial: T) => [T, (next: T | ((prev: T) => T)) => void];
  useEffect: (effect: () => void | (() => void), deps: readonly unknown[]) => void;
};
type Api = {
  getProjectDesktopRunners(projectId: string): Promise<{ runners: SectionRunner[] }>;
  getEpics(projectId: string): Promise<unknown>;
};
type State = {
  key: string;
  runners: SectionRunner[];
  epics: SectionEpic[];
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
      epics: [],
      runnerError: localOnly ? null : 'Checking connected machines...',
    };
    const [state, setState] = useState<State>(empty);
    useEffect(() => {
      let cancelled = false;
      let generation = 0;
      const reload = async () => {
        const ticket = ++generation;
        const [machines, epics] = await Promise.allSettled([
          localOnly ? Promise.resolve({ runners: [] }) : api.getProjectDesktopRunners(projectId),
          api.getEpics(projectId),
        ]);
        if (cancelled || ticket !== generation) return;
        setState({
          key,
          runners: machines.status === 'fulfilled' ? (machines.value.runners ?? []) : [],
          runnerError:
            machines.status === 'rejected'
              ? 'Could not check connected machines. Check your Hub connection.'
              : null,
          epics:
            epics.status === 'fulfilled' && Array.isArray(epics.value)
              ? epics.value.filter(
                  (e: SectionEpic) =>
                    e.manager_state === 'orchestrating' ||
                    e.autonomous === 1 ||
                    e.autonomous_running === 1,
                )
              : [],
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
    }, [api, projectId, localOnly, key, refreshKey]);
    return state.key === key ? state : empty;
  };
}

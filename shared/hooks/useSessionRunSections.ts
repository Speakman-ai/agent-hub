import { subscribeDesktopRunnerStatus } from '../utils/desktopRunSession';
import type { SectionRunner } from '../utils/sessionRunSections';

type Hooks = {
  useState: <T>(initial: T) => [T, (next: T | ((prev: T) => T)) => void];
  useEffect: (effect: () => void | (() => void), deps: readonly unknown[]) => void;
};
type Api = {
  getProjectDesktopRunners(projectId: string): Promise<{ runners: SectionRunner[] }>;
};
type State = {
  key: string;
  runners: SectionRunner[];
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
      runnerError: localOnly ? null : 'Checking connected machines...',
    };
    const [state, setState] = useState<State>(empty);
    useEffect(() => {
      let cancelled = false;
      let generation = 0;
      const reload = async () => {
        const ticket = ++generation;
        const [machines] = await Promise.allSettled([
          localOnly ? Promise.resolve({ runners: [] }) : api.getProjectDesktopRunners(projectId),
        ]);
        if (cancelled || ticket !== generation) return;
        setState({
          key,
          runners: machines.status === 'fulfilled' ? (machines.value.runners ?? []) : [],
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
    }, [api, projectId, localOnly, key, refreshKey]);
    return state.key === key ? state : empty;
  };
}

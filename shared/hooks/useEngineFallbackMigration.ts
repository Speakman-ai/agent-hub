/**
 * Moves the open session off an engine with no signed-in models, to the first
 * engine that has some, so the picker matches what a turn would use.
 *
 * One attempt per session and engine pair for each model config the app
 * loads. A failed save rolls the picker back to the old engine, which is
 * exactly the state that starts a migration; without the limit every
 * rollback would send another request. A newly loaded config (for example
 * after the person signs in to an engine) allows one new attempt.
 */

type ReactHooks = {
  useEffect: (effect: () => void | (() => void), dependencies: readonly unknown[]) => void;
  useRef: <T>(initialValue: T) => { current: T };
};

export interface EngineMigrationTarget {
  engine: string;
  model: string;
}

export interface EngineFallbackMigrationOptions<Config> {
  modelConfig: Config | null | undefined;
  activeSessionId: string | null | undefined;
  sessionEngine: string;
  /** Where to move `sessionEngine` under this config, or null to stay. */
  pick: (modelConfig: Config, sessionEngine: string) => EngineMigrationTarget | null;
  migrate: (sessionId: string, target: EngineMigrationTarget) => unknown;
}

// Web and native install different React versions. Use the renderer's own hooks.
export function createUseEngineFallbackMigration({ useEffect, useRef }: ReactHooks) {
  return function useEngineFallbackMigration<Config>(
    options: EngineFallbackMigrationOptions<Config>,
  ): void {
    const { modelConfig, activeSessionId, sessionEngine } = options;
    const latest = useRef(options);
    latest.current = options;
    const attempted = useRef<{ config: unknown; keys: Set<string> }>({
      config: null,
      keys: new Set(),
    });

    useEffect(() => {
      if (!modelConfig || !activeSessionId) return;
      if (attempted.current.config !== modelConfig) {
        attempted.current = { config: modelConfig, keys: new Set() };
      }
      const target = latest.current.pick(modelConfig, sessionEngine);
      if (!target || target.engine === sessionEngine) return;
      const key = `${activeSessionId}\u0000${sessionEngine}\u0000${target.engine}`;
      if (attempted.current.keys.has(key)) return;
      attempted.current.keys.add(key);
      latest.current.migrate(activeSessionId, target);
    }, [modelConfig, activeSessionId, sessionEngine]);
  };
}

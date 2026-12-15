/**
 * Sets the picker for the open session whenever the open session or the
 * session rows change: the session's newest pending choice when a selection
 * for it is still queued or in flight (also after switching away and back),
 * otherwise its row. The selection queue sets the row and the picker itself
 * when it drains (shared/utils/sessionModelChange.ts).
 */

type ReactHooks = {
  useEffect: (effect: () => void | (() => void), dependencies: readonly unknown[]) => void;
  useRef: <T>(initialValue: T) => { current: T };
};

interface SessionRowLike {
  id?: unknown;
  engine?: unknown;
  model?: unknown;
}

export interface SessionPickerSyncOptions {
  activeSessionId: string | null | undefined;
  sessions: readonly SessionRowLike[];
  pendingChoice: (sessionId: string) => { engine: string; model: string } | null;
  setSessionEngine: (engine: string) => void;
  setSessionModel: (model: string) => void;
}

// Web and native install different React versions. Use the renderer's own hooks.
export function createUseSessionPickerSync({ useEffect, useRef }: ReactHooks) {
  return function useSessionPickerSync(options: SessionPickerSyncOptions): void {
    const { activeSessionId, sessions } = options;
    const latest = useRef(options);
    latest.current = options;
    useEffect(() => {
      const { pendingChoice, setSessionEngine, setSessionModel } = latest.current;
      if (!activeSessionId) return;
      const pending = pendingChoice(activeSessionId);
      if (pending) {
        setSessionEngine(pending.engine);
        setSessionModel(pending.model);
        return;
      }
      const session = sessions.find((s) => s.id === activeSessionId);
      if (typeof session?.engine === 'string' && session.engine) {
        setSessionEngine(session.engine);
      }
      if (typeof session?.model === 'string' && session.model) {
        setSessionModel(session.model);
      }
    }, [activeSessionId, sessions]);
  };
}

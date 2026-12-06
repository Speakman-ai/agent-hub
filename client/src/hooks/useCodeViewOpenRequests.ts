import { useEffect, useRef } from 'react';
import type { codeModeAvailable } from '../utils/codeMode';
import { currentHubUrl } from '../components/LocalSessionAction';

type Target = { hubUrl: string; projectId: string; sessionId: string };
type Session = NonNullable<Parameters<typeof codeModeAvailable>[0]> & { agent_id?: string };

/** Explicit native opens (header, import and links) join the session view controller. */
export function useCodeViewOpenRequests(params: {
  enabled: boolean;
  navigationKey: string;
  navigationVersion(): number;
  getSession(id: string): Session | Promise<Session>;
  open(session: Session, projectId: string): void;
  onError(message: string): void;
}) {
  const latest = useRef(params);
  latest.current = params;
  useEffect(() => {
    if (!params.enabled) return;
    let generation = 0;
    const off = window.electronAPI?.onOpenCodeViewRequest?.((target: Target) => {
      if (new URL(target.hubUrl).origin !== new URL(currentHubUrl()).origin) return;
      const mine = ++generation;
      const key = latest.current.navigationKey;
      const version = latest.current.navigationVersion();
      const current = () =>
        generation === mine &&
        latest.current.navigationKey === key &&
        latest.current.navigationVersion() === version;
      void Promise.resolve(latest.current.getSession(target.sessionId))
        .then((session) => {
          if (!current()) return;
          if (
            session.id !== target.sessionId ||
            (session.project_id && session.project_id !== target.projectId)
          )
            return;
          latest.current.open(session, target.projectId);
        })
        .catch((err: unknown) => {
          if (current()) latest.current.onError(err instanceof Error ? err.message : String(err));
        });
    });
    return () => {
      generation += 1;
      off?.();
    };
  }, [params.enabled]);
}

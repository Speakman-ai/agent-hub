import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  CodeViewApi,
  CodeViewSessionRef,
  CodeViewState,
  CodeViewStatus,
} from './codeViewModel';

/**
 * Asks Electron main to show the session's workbench whenever the Code view
 * comes on screen for it, and follows its status (download, start, ready,
 * error). `status` is null until main reports on this session.
 */
export function useCodeViewSession(params: {
  api: CodeViewApi | null;
  session: CodeViewSessionRef | null;
  active: boolean;
}): { status: CodeViewStatus | null; error: string | null; retry: () => void } {
  const { api, session, active } = params;
  const [state, setState] = useState<CodeViewState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const hubUrl = session?.hubUrl ?? null;
  const projectId = session?.projectId ?? null;
  const sessionId = session?.sessionId ?? null;
  // Results of an earlier show that arrive after the session changed are dropped.
  const generation = useRef(0);

  useEffect(() => {
    if (!api) return undefined;
    let live = true;
    api
      .getState()
      .then((s) => {
        if (live && s) setState(s);
      })
      .catch(() => undefined);
    const off = api.onState((s) => setState(s));
    return () => {
      live = false;
      off();
    };
  }, [api]);

  const show = useCallback(() => {
    if (!api || !hubUrl || !projectId || !sessionId) return;
    const mine = ++generation.current;
    setError(null);
    api
      .show({ hubUrl, projectId, sessionId })
      .then((result) => {
        if (generation.current === mine && !result.ok) setError(result.error);
      })
      .catch((err: unknown) => {
        if (generation.current === mine) {
          setError(err instanceof Error ? err.message : String(err));
        }
      });
  }, [api, hubUrl, projectId, sessionId]);

  useEffect(() => {
    if (!active) {
      generation.current += 1;
      return;
    }
    show();
  }, [active, show]);

  const shown = state?.shown;
  const status = shown && sessionId && shown.sessionId === sessionId ? shown.status : null;
  return {
    status: error ? { state: 'error', message: error } : status,
    error,
    retry: show,
  };
}

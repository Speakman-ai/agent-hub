import { useCallback, useEffect, useRef, useState } from 'react';
import { sessionViewKey } from './sessionViewStorage';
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
  onFailure?: (error: string) => void;
}): {
  status: CodeViewStatus | null;
  error: string | null;
  retry: () => void;
  dismiss: () => void;
} {
  const { api, session, active } = params;
  const [state, setState] = useState<CodeViewState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const hubUrl = session?.hubUrl ?? null;
  const projectId = session?.projectId ?? null;
  const sessionId = session?.sessionId ?? null;
  // Results of an earlier show that arrive after the session changed are dropped.
  const generation = useRef(0);
  const onFailure = useRef(params.onFailure);
  onFailure.current = params.onFailure;
  useEffect(() => {
    setError(null);
  }, [hubUrl, projectId, sessionId]);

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
    const fail = (message: string) => {
      if (generation.current !== mine) return;
      setError(message);
      onFailure.current?.(message);
    };
    api
      .show({ hubUrl, projectId, sessionId })
      .then((result) => {
        if (!result.ok) fail(result.error);
      })
      .catch((err: unknown) => {
        fail(err instanceof Error ? err.message : String(err));
      });
  }, [api, hubUrl, projectId, sessionId]);

  useEffect(() => {
    if (!active) {
      generation.current += 1;
      return;
    }
    show();
    return () => {
      generation.current += 1;
    };
  }, [active, show]);

  const shown = state?.shown;
  const status =
    shown &&
    sessionId &&
    shown.sessionId === sessionId &&
    !!hubUrl &&
    sessionViewKey(shown.hubUrl, shown.projectId, shown.sessionId) ===
      sessionViewKey(hubUrl, projectId ?? '', sessionId) &&
    shown.projectId === projectId
      ? shown.status
      : null;
  return {
    status: error ? { state: 'error', message: error } : status,
    error,
    retry: show,
    dismiss: () => setError(null),
  };
}

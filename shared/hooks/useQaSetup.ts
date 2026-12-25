import { useCallback, useEffect, useRef, useState } from 'react';
import type { FinalizeQaSetupWire } from '../utils/finalizeQa.js';
import type { FinalizeQaSetupPage } from '../utils/finalizeQaSettings.js';
import type { QaSetupAction } from '../utils/qaNextStep.js';
import {
  QA_READINESS_EVENT_ACTION,
  QA_READINESS_POLL_MS,
  type QaReadinessState,
} from '../utils/qaReadiness.js';
import { QA_SETUP_EVENT_ACTION, type QaSetupLink, type QaSetupState } from '../utils/qaSetup.js';

export interface QaSetupApi {
  getQaReadiness: (projectId: string) => Promise<QaReadinessState>;
  getFinalizeQaSetup: (projectId: string) => Promise<FinalizeQaSetupWire>;
  getQaSetup: (projectId: string) => Promise<QaSetupState>;
  getQaSetupLink: (projectId: string) => Promise<QaSetupLink>;
  setQaSetupLinkHidden: (projectId: string, hidden: boolean) => Promise<QaSetupLink>;
  startQaReadiness: (projectId: string) => Promise<unknown>;
  cancelQaReadiness: (projectId: string) => Promise<unknown>;
  startQaSetup: (projectId: string) => Promise<{ sessionId: string; agentId: string }>;
  clearQaSetup: (projectId: string) => Promise<unknown>;
  addQaAgent: (projectId: string) => Promise<unknown>;
}

export interface QaSetupData {
  readiness: QaReadinessState;
  config: FinalizeQaSetupWire;
  setup: QaSetupState;
  link: QaSetupLink;
}

type QaUpdate = { projectId?: string | null; action?: string | null };
/** Calls the listener for every `qa_update` event. Must keep its identity between renders. */
export type QaUpdateSubscribe = (listener: (event: QaUpdate) => void) => () => void;

export interface QaSetupHandlers {
  onTurnOn?: (action: Extract<QaSetupAction, { do: 'turn_on' }>) => void;
  onOpenPage?: (page: FinalizeQaSetupPage) => void;
  onOpenSession?: (session: { sessionId: string; agentId?: string }) => void;
  onAgentsChange?: () => void;
  /** What guided setup recorded changed, possibly because QA was just turned on. */
  onSetupChange?: () => unknown;
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const KEYS = ['readiness', 'config', 'setup', 'link'] as const;
type Key = (typeof KEYS)[number];

/**
 * Everything `qaSetupView` needs about a project, kept current, and `run` to
 * carry out its actions. A new `refreshKey` reads it all again.
 */
export function useQaSetup({
  api,
  projectId,
  subscribe,
  refreshKey,
  handlers = {},
}: {
  api: QaSetupApi;
  projectId: string;
  subscribe?: QaUpdateSubscribe;
  refreshKey?: unknown;
  handlers?: QaSetupHandlers;
}) {
  const [state, setState] = useState<{ projectId: string; data: Partial<QaSetupData> }>({
    projectId,
    data: {},
  });
  const [errors, setErrors] = useState<Partial<Record<Key, string>>>({});
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Per part, only the newest answer may write.
  const latest = useRef<Record<Key, number>>({ readiness: 0, config: 0, setup: 0, link: 0 });
  const current = useRef(handlers);
  current.current = handlers;

  const load = useCallback(
    async (...keys: Key[]) => {
      const reads: { [K in Key]: () => Promise<QaSetupData[K]> } = {
        readiness: () => api.getQaReadiness(projectId),
        config: () => api.getFinalizeQaSetup(projectId),
        setup: () => api.getQaSetup(projectId),
        link: () => api.getQaSetupLink(projectId),
      };
      await Promise.all(
        (keys.length > 0 ? keys : KEYS).map(async (key) => {
          const mine = ++latest.current[key];
          let error: string | undefined;
          try {
            const value = await reads[key]();
            if (latest.current[key] !== mine) return;
            setState((s) => ({
              projectId,
              data: { ...(s.projectId === projectId ? s.data : {}), [key]: value },
            }));
          } catch (e) {
            if (latest.current[key] !== mine) return;
            error = errorText(e);
          }
          setErrors((old) => ({ ...old, [key]: error }));
        }),
      );
    },
    [api, projectId],
  );

  useEffect(() => {
    setErrors({});
    setActionError(null);
  }, [projectId]);

  useEffect(() => {
    void load();
    const counts = latest.current;
    return () => {
      for (const key of KEYS) counts[key] += 1;
    };
  }, [load, refreshKey]);

  useEffect(
    () =>
      subscribe?.((event) => {
        if (event?.projectId !== projectId) return;
        const { action } = event;
        if (action === QA_READINESS_EVENT_ACTION || action === 'environments_updated') {
          void load('readiness');
        } else if (action === QA_SETUP_EVENT_ACTION) {
          void load();
          void current.current.onSetupChange?.();
        }
      }),
    [subscribe, projectId, load],
  );

  const known = state.projectId === projectId ? state.data : {};
  const running = !!known.readiness?.running;
  useEffect(() => {
    if (!running) return undefined;
    // Events say so sooner; this covers a connection that dropped.
    const timer = setInterval(() => void load('readiness'), QA_READINESS_POLL_MS);
    return () => clearInterval(timer);
  }, [running, load]);

  // What could be missing was settled before the check, maybe in another tab.
  const ended = known.readiness ? (known.readiness.lastAttempt?.id ?? '') : null;
  const seen = useRef({ projectId, ended });
  useEffect(() => {
    const before = seen.current;
    seen.current = { projectId, ended };
    if (before.projectId !== projectId || before.ended === null || ended === null) return;
    if (before.ended !== ended) void load('config');
  }, [projectId, ended, load]);

  const attempt = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setActionError(null);
    try {
      await work();
    } catch (e) {
      setActionError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const run = (action: QaSetupAction): void => {
    const on = current.current;
    switch (action.do) {
      case 'turn_on':
        return on.onTurnOn?.(action);
      case 'open_page':
        return on.onOpenPage?.(action.page);
      case 'open_session':
        return on.onOpenSession?.({
          sessionId: action.sessionId,
          agentId: action.agentId ?? undefined,
        });
      case 'start_setup':
        return void attempt(async () => on.onOpenSession?.(await api.startQaSetup(projectId)));
      case 'start_check':
        return void attempt(async () => {
          await api.startQaReadiness(projectId);
          await load('readiness');
        });
      case 'cancel_check':
        return void attempt(async () => {
          await api.cancelQaReadiness(projectId);
          await load('readiness');
        });
      case 'clear_setup':
        return void attempt(async () => {
          await api.clearQaSetup(projectId);
          await load('setup', 'link');
        });
      case 'add_qa_agent':
        return void attempt(async () => {
          await api.addQaAgent(projectId);
          on.onAgentsChange?.();
          await load();
        });
    }
  };

  const showLink = (): void =>
    void attempt(async () => {
      await api.setQaSetupLinkHidden(projectId, false);
      await load('link');
    });

  const loadError = KEYS.map((key) => errors[key]).find(Boolean) ?? null;
  return {
    /** Null until every part was read once. */
    data: KEYS.every((key) => known[key]) ? (known as QaSetupData) : null,
    loadError,
    actionError,
    busy,
    run,
    showLink,
    reload: () => void load(),
  };
}

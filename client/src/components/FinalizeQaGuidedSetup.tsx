import { useCallback, useEffect, useRef, useState } from 'react';
import { Loader2, Sparkles } from 'lucide-react';
import {
  QA_SETUP_EVENT_ACTION,
  QA_SETUP_INTRO,
  qaTurnOnLine,
  type QaSetupState,
} from '@shared/utils/qaSetup';
import { api } from '../utils/api';

const buttonClass =
  'inline-flex flex-shrink-0 items-center gap-1.5 rounded-md border border-gray-700 px-2 py-1 text-xs text-gray-300 hover:bg-gray-800 disabled:opacity-50';

/** Starts the "Set up QA" session, and shows what an earlier one left to happen. */
export default function FinalizeQaGuidedSetup({
  projectId,
  onOpenSession,
  onProjectsChange,
}: {
  projectId: string;
  onOpenSession?: (session: { sessionId: string; agentId?: string }) => void;
  onProjectsChange?: () => unknown;
}) {
  const [state, setState] = useState<QaSetupState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Only the newest answer may write.
  const latest = useRef(0);

  const load = useCallback(async (request: () => Promise<QaSetupState>) => {
    const mine = ++latest.current;
    try {
      const next = await request();
      if (latest.current !== mine) return;
      setState(next);
      setError(null);
    } catch (e) {
      if (latest.current === mine) setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    void load(() => api.getQaSetup(projectId));
    const onUpdate = (e: Event) => {
      const { detail } = e as CustomEvent<{ projectId?: string; action?: string }>;
      if (detail?.projectId !== projectId || detail.action !== QA_SETUP_EVENT_ACTION) return;
      void load(() => api.getQaSetup(projectId));
      // It may be gone because QA was just turned on.
      void onProjectsChange?.();
    };
    window.addEventListener('qa_update', onUpdate);
    return () => {
      latest.current += 1;
      window.removeEventListener('qa_update', onUpdate);
    };
  }, [projectId, load, onProjectsChange]);

  const run = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const clear = () => void run(() => load(() => api.clearQaSetup(projectId)));
  const start = () => void run(async () => onOpenSession?.(await api.startQaSetup(projectId)));

  const { notApplicable, turnOn } = state ?? { notApplicable: null, turnOn: null };
  return (
    <div
      className="space-y-2 rounded-lg border border-gray-700/80 bg-gray-900/40 p-3 text-xs"
      data-testid="finalize-qa-guided-setup"
    >
      {notApplicable ? (
        <div className="flex items-start justify-between gap-3">
          <p className="min-w-0 text-gray-300">
            QA does not apply to this project. {notApplicable.reason}
          </p>
          <button type="button" className={buttonClass} disabled={busy} onClick={clear}>
            It does apply
          </button>
        </div>
      ) : (
        <div className="flex items-start justify-between gap-3">
          <p className="min-w-0 text-gray-500">{QA_SETUP_INTRO}</p>
          <button type="button" className={buttonClass} disabled={busy} onClick={start}>
            {busy ? (
              <Loader2 size={12} className="animate-spin" />
            ) : (
              <Sparkles size={12} className="text-emerald-400" />
            )}
            Set up QA
          </button>
        </div>
      )}
      {turnOn && (
        <div className="flex items-start justify-between gap-3" role="status">
          <p
            className={`min-w-0 ${turnOn.status === 'failed' ? 'text-amber-300' : 'text-gray-300'}`}
          >
            {qaTurnOnLine(turnOn)}
          </p>
          <span className="flex flex-shrink-0 gap-2">
            {turnOn.sessionName && (
              <button
                type="button"
                className={buttonClass}
                onClick={() =>
                  onOpenSession?.({
                    sessionId: turnOn.sessionId,
                    agentId: turnOn.agentId ?? undefined,
                  })
                }
              >
                Open session
              </button>
            )}
            <button type="button" className={buttonClass} disabled={busy} onClick={clear}>
              {turnOn.status === 'failed' ? 'Dismiss' : 'Cancel'}
            </button>
          </span>
        </div>
      )}
      {error && (
        <p className="text-red-400" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

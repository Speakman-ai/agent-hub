import { useCallback, useEffect, useRef, useState } from 'react';
import {
  QA_READINESS_OVERRIDE_HINT,
  QA_READINESS_POLL_MS,
  qaReadinessStatusLine,
  type QaReadinessGap,
  type QaReadinessState,
} from '@shared/utils/qaReadiness';
import { api } from '../utils/api';

const buttonClass =
  'rounded-md border border-gray-700 px-2 py-1 text-xs text-gray-300 hover:bg-gray-800 disabled:opacity-50';

/**
 * Why Finalize QA could not be turned on, with the readiness check that says so
 * and the way around it.
 */
export default function FinalizeQaRefusal({
  projectId,
  gap: refusedFor,
  busy,
  onTurnOn,
}: {
  projectId: string;
  gap: QaReadinessGap;
  busy: boolean;
  onTurnOn: (override: boolean) => void;
}) {
  const [state, setState] = useState<QaReadinessState | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Only the newest answer may write.
  const latest = useRef(0);

  const load = useCallback(
    async (before?: () => Promise<unknown>) => {
      const mine = ++latest.current;
      try {
        await before?.();
        const next = await api.getQaReadiness(projectId);
        if (latest.current !== mine) return;
        setState(next);
        setError(null);
      } catch (e) {
        if (latest.current === mine) setError(e instanceof Error ? e.message : String(e));
      }
    },
    [projectId],
  );

  useEffect(() => {
    void load();
    return () => {
      latest.current += 1;
    };
  }, [load]);

  const running = state?.running ?? null;
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => void load(), QA_READINESS_POLL_MS);
    return () => clearInterval(timer);
  }, [running, load]);

  const gap = state ? state.gap : refusedFor;
  const shown = running ?? state?.lastAttempt ?? null;
  return (
    <div
      className="space-y-2 rounded-lg border border-amber-900/50 bg-amber-950/20 p-3 text-xs"
      data-testid="finalize-qa-refusal"
      role="status"
    >
      {gap ? (
        <>
          <p className="text-amber-300">QA is still off. {gap.message}</p>
          <p className="text-gray-300">{gap.nextStep}</p>
        </>
      ) : (
        <p className="text-emerald-400">The readiness check passed. You can turn QA on now.</p>
      )}
      {shown && <p className="text-gray-500">{qaReadinessStatusLine(shown)}</p>}
      {error && (
        <p className="text-red-400" role="alert">
          {error}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        {running ? (
          <button
            type="button"
            className={buttonClass}
            onClick={() => void load(() => api.cancelQaReadiness(projectId))}
          >
            Cancel check
          </button>
        ) : (
          <button
            type="button"
            className={buttonClass}
            onClick={() => void load(() => api.startQaReadiness(projectId))}
          >
            Run readiness check
          </button>
        )}
        <button
          type="button"
          className={buttonClass}
          disabled={busy}
          onClick={() => onTurnOn(gap !== null)}
        >
          {gap ? 'Turn on anyway' : 'Turn on QA'}
        </button>
      </div>
      {gap && <p className="text-gray-500">{QA_READINESS_OVERRIDE_HINT}</p>}
    </div>
  );
}

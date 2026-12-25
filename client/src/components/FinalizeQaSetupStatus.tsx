import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, Loader2 } from 'lucide-react';
import type { FinalizeQaSetupWire } from '@shared/utils/finalizeQa';
import {
  FINALIZE_QA_GAP_FIXES,
  finalizeQaSetupSummary,
  type FinalizeQaSetupPage,
} from '@shared/utils/finalizeQaSettings';
import { api } from '../utils/api';

const linkClass = 'text-xs text-blue-400 hover:text-blue-300 disabled:opacity-50';

/** Whether Finalize QA can run on the default branch, what is missing, and where to fix it. */
export default function FinalizeQaSetupStatus({
  projectId,
  onOpenPage,
  onAgentsChange,
}: {
  projectId: string;
  onOpenPage?: (page: FinalizeQaSetupPage) => void;
  onAgentsChange?: () => void;
}) {
  const [setup, setSetup] = useState<FinalizeQaSetupWire | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // Only the latest check may write: a slow one can outlive a project switch.
  const latest = useRef(0);

  const check = useCallback(
    async (before?: () => Promise<unknown>) => {
      const mine = ++latest.current;
      setBusy(true);
      setError(null);
      try {
        await before?.();
        const next = await api.getFinalizeQaSetup(projectId);
        if (latest.current === mine) setSetup(next);
      } catch (e) {
        if (latest.current === mine) setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (latest.current === mine) setBusy(false);
      }
    },
    [projectId],
  );

  useEffect(() => {
    setSetup(null);
    void check();
    return () => {
      latest.current += 1;
    };
  }, [check]);

  const addQaAgent = () =>
    check(async () => {
      await api.addQaAgent(projectId);
      onAgentsChange?.();
    });

  const ready = setup?.gaps.length === 0;
  const Icon = ready ? CheckCircle2 : AlertTriangle;
  return (
    <div
      className="rounded-lg border border-gray-700/80 bg-gray-900/40 p-3 space-y-2"
      data-testid="finalize-qa-setup"
    >
      <div className="flex items-start justify-between gap-3">
        <p className="min-w-0 text-xs text-gray-300">
          {!setup ? (
            busy ? (
              'Checking whether QA can run…'
            ) : (
              'Could not check whether QA can run.'
            )
          ) : (
            <>
              <Icon
                size={13}
                className={`mr-1.5 inline ${ready ? 'text-emerald-400' : 'text-amber-400'}`}
              />
              {finalizeQaSetupSummary(setup)}
            </>
          )}
          {setup?.branch && <span className="text-gray-500"> Checked on {setup.branch}.</span>}
        </p>
        <button
          type="button"
          disabled={busy}
          onClick={() => void check()}
          className={`${linkClass} inline-flex flex-shrink-0 items-center gap-1`}
        >
          {busy && <Loader2 size={11} className="animate-spin" />}
          Check again
        </button>
      </div>
      {setup && !ready && (
        <ul className="space-y-2">
          {setup.gaps.map((gap) => (
            <li key={gap.code} className="text-xs" data-testid={`finalize-qa-gap-${gap.code}`}>
              <p className="text-gray-300">{gap.message}</p>
              {gap.code === 'preview_config_unreadable' && setup.configError && (
                <p className="break-words text-gray-500">{setup.configError}</p>
              )}
              <div className="mt-0.5 flex flex-wrap gap-x-4 gap-y-1">
                {FINALIZE_QA_GAP_FIXES[gap.code].map((fix) => (
                  <button
                    key={fix.label}
                    type="button"
                    disabled={busy}
                    onClick={() => ('page' in fix ? onOpenPage?.(fix.page) : void addQaAgent())}
                    className={linkClass}
                  >
                    {fix.label}
                  </button>
                ))}
              </div>
            </li>
          ))}
        </ul>
      )}
      {error && (
        <p className="text-xs text-red-400" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

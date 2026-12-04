import { useMemo, useState } from 'react';
import { engineLabel, parseFinalizeReviewEngineChoice } from '@shared/utils/engineStartFailure';
import { api } from '../../utils/api';
import { clientMachineId } from '../../utils/clientMachine';

/**
 * A Finalize stop note whose machine review could not start the reviewer's
 * engine: the reason, then Review with another engine. Picking one starts
 * Finalize again with that engine for its review; the person can also keep
 * it as the machine's review engine. Finalize never switches on its own.
 */
export default function FinalizeReviewEngineBlock({
  message,
}: {
  message: { content?: string; metadata?: unknown };
}) {
  const choice = useMemo(
    () => parseFinalizeReviewEngineChoice(message.metadata),
    [message.metadata],
  );
  const [remember, setRemember] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!choice) return null;
  const { projectId, cardId, sessionId, machine } = choice;

  async function run(engine: string) {
    setBusy(true);
    setError(null);
    try {
      const body = {
        mode: 'full',
        machineId: clientMachineId() ?? undefined,
        reviewerEngine: engine,
        rememberReviewerEngine: remember,
      };
      if (cardId) await api.startFinalizeRun(projectId, cardId, body);
      else await api.startFinalizeRunForSession(projectId, sessionId, body);
    } catch (err) {
      setError((err as Error)?.message || 'Could not start Finalize.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="my-2 rounded-lg border border-gray-800 bg-gray-900/60 px-3 py-2 text-xs text-gray-300"
      data-testid="finalize-review-engine-block"
    >
      <p className="whitespace-pre-wrap break-words">{message.content}</p>
      {choice.engineChoices.length === 0 ? (
        <p className="mt-2 text-gray-500">No other engine can start on {machine} either.</p>
      ) : (
        <div className="mt-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-gray-400">Review with another engine:</span>
            {choice.engineChoices.map((engine) => (
              <button
                key={engine}
                type="button"
                disabled={busy}
                onClick={() => void run(engine)}
                className="rounded border border-gray-700 bg-gray-800 px-1.5 py-0.5 text-[11px] text-gray-200 hover:bg-gray-700 disabled:opacity-50"
                data-testid={`finalize-review-engine-${engine}`}
              >
                {engineLabel(engine)}
              </button>
            ))}
          </div>
          <label className="mt-1 flex items-center gap-1.5 text-[11px] text-gray-400">
            <input
              type="checkbox"
              checked={remember}
              onChange={(e) => setRemember(e.target.checked)}
              data-testid="finalize-review-engine-remember"
            />
            Use it for every review on {machine}
          </label>
        </div>
      )}
      {error && <p className="mt-1 text-[11px] text-red-300">{error}</p>}
    </div>
  );
}

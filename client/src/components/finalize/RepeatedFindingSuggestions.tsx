import { useCallback, useState, useSyncExternalStore } from 'react';
import { Lightbulb } from 'lucide-react';
import {
  CORRECTION_CHECK_STARTED_EVENT,
  findingCheckSuggestionHeadline,
  OPEN_SESSION_EVENT,
  type CorrectionCheckStartedDetail,
} from '@shared/utils/correctionCheck';
import {
  createFindingCheckSuggestionStore,
  type RunSuggestionSnapshot,
} from '@shared/utils/findingCheckSuggestionStore';
import { api } from '../../utils/api';
import TurnIntoCheckButton from '../correction/TurnIntoCheckButton';

export const findingCheckSuggestionStore = createFindingCheckSuggestionStore({
  getRunCheckSuggestions: (runId) => api.getRunCheckSuggestions(runId),
  dismissCheckSuggestion: (projectId, key) => api.dismissCheckSuggestion(projectId, key),
  undoDismissCheckSuggestion: (projectId, key) => api.undoDismissCheckSuggestion(projectId, key),
});

// A check that started stops its pattern being suggested.
if (typeof window !== 'undefined') {
  window.addEventListener(CORRECTION_CHECK_STARTED_EVENT, () =>
    findingCheckSuggestionStore.refreshAll(),
  );
}

const NO_SUGGESTIONS: RunSuggestionSnapshot = {
  projectId: null,
  suggestions: [],
  dismissed: new Set(),
};

function useRunCheckSuggestions(
  runId: string | null | undefined,
  round: number,
): RunSuggestionSnapshot {
  const subscribe = useCallback(
    (cb: () => void) =>
      runId ? findingCheckSuggestionStore.subscribe(runId, round, cb) : () => {},
    [runId, round],
  );
  const get = useCallback(
    () => (runId ? findingCheckSuggestionStore.getSnapshot(runId) : NO_SUGGESTIONS),
    [runId],
  );
  return useSyncExternalStore(subscribe, get, get);
}

/**
 * "This finding keeps coming back": shown in a review round block for each
 * pattern the run raised that has crossed the project's session threshold.
 * Only the run's latest round that raised a pattern shows it, so a long loop
 * does not repeat the same card on every round.
 */
export default function RepeatedFindingSuggestions({
  runId,
  round,
}: {
  runId: string | null | undefined;
  round: number;
}) {
  const { projectId, suggestions: all, dismissed } = useRunCheckSuggestions(runId, round);
  const [error, setError] = useState<string | null>(null);
  const suggestions = all.filter((s) => s.latestRoundInRun == null || s.latestRoundInRun === round);

  if (!projectId || suggestions.length === 0) return null;

  const setDismissed = async (key: string, on: boolean) => {
    setError(null);
    try {
      await findingCheckSuggestionStore.setDismissed(projectId, key, on);
    } catch (e: any) {
      setError(e?.message || (on ? 'Could not dismiss' : 'Could not undo'));
    }
  };
  const dismiss = (key: string) => setDismissed(key, true);
  const undo = (key: string) => setDismissed(key, false);

  const openSession = (agentId: string, sessionId: string) => {
    const detail: CorrectionCheckStartedDetail = { agentId, sessionId, projectId };
    window.dispatchEvent(new CustomEvent(OPEN_SESSION_EVENT, { detail }));
  };

  return (
    <div className="mb-2 space-y-2">
      {suggestions.map((s) =>
        dismissed.has(s.findingKey) ? (
          <div
            key={s.findingKey}
            data-testid="repeated-finding-dismissed"
            className="flex items-center gap-2 rounded border border-slate-700 px-3 py-1.5 text-xs text-slate-500"
          >
            <span>Suggestion dismissed for {s.filePath}.</span>
            <button
              type="button"
              onClick={() => undo(s.findingKey)}
              className="text-slate-300 hover:text-white"
            >
              Undo
            </button>
          </div>
        ) : (
          <section
            key={s.findingKey}
            data-testid="repeated-finding-suggestion"
            data-finding-key={s.findingKey}
            className="rounded border border-sky-800/60 bg-sky-950/30 px-3 py-2 text-xs text-slate-300"
          >
            <div className="flex items-start gap-2">
              <Lightbulb size={14} className="mt-0.5 flex-shrink-0 text-sky-300" />
              <div className="min-w-0 flex-1 space-y-1">
                <p className="text-slate-200">{findingCheckSuggestionHeadline(s)}</p>
                <p className="font-mono text-[10px] text-slate-500 truncate">{s.filePath}</p>
                <ul className="flex flex-wrap gap-x-3 gap-y-0.5" aria-label="Example sessions">
                  {s.examples.map((e) => (
                    <li key={e.sessionId}>
                      {e.name && e.agentId ? (
                        <button
                          type="button"
                          data-testid="repeated-finding-example"
                          onClick={() => openSession(e.agentId!, e.sessionId)}
                          className="text-sky-300 hover:text-sky-200 underline-offset-2 hover:underline"
                        >
                          {e.name}
                        </button>
                      ) : (
                        <span className="text-slate-500">Another user&apos;s session</span>
                      )}
                    </li>
                  ))}
                </ul>
                <div className="flex items-center gap-3 pt-0.5">
                  {s.sourceFindingId ? (
                    <TurnIntoCheckButton
                      sourceType="finding"
                      sourceId={s.sourceFindingId}
                      className="text-[11px] font-medium text-sky-200 hover:text-white transition-colors"
                    />
                  ) : null}
                  <button
                    type="button"
                    data-testid="repeated-finding-dismiss"
                    onClick={() => dismiss(s.findingKey)}
                    className="text-[11px] text-slate-500 hover:text-slate-300"
                  >
                    Dismiss
                  </button>
                </div>
              </div>
            </div>
          </section>
        ),
      )}
      {error ? (
        <p role="alert" className="text-xs text-red-300">
          {error}
        </p>
      ) : null}
    </div>
  );
}

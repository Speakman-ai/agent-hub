import { useEffect, useState } from 'react';
import { FlaskConical, Loader2 } from 'lucide-react';
import {
  LESSON_EVAL_NOISE_NOTE,
  NO_EVALS_TEXT,
  lessonEvalView,
  verdictText,
} from '@shared/utils/lessonEvalEvidence';
import { api } from '../utils/api';
import { formatDateTime } from '../utils/time';

/**
 * Eval evidence for one pending lesson, shown beside Approve. Evidence only:
 * nothing here approves or rejects, and no state disables Approve. Eval ids
 * and errors are rendered as plain text.
 */
export default function LessonEvalEvidence({
  projectId,
  imp,
  canReview,
  onAddEvals,
  onChanged,
}: {
  projectId: string;
  imp: any;
  canReview: boolean;
  onAddEvals?: () => void;
  onChanged?: () => void;
}) {
  const evidence = imp?.evidence?.evals ?? null;
  const [mergeInto, setMergeInto] = useState<string | null>(evidence?.mergeIntoLessonId ?? null);
  const [requested, setRequested] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // A new result (or a refetch showing the run is over) ends the local wait.
  const computedAt = evidence?.computedAt ?? null;
  const serverRunning = Boolean(imp?.evalStatus?.running);
  const lastRunEndedAt = imp?.evalStatus?.lastRunEndedAt ?? null;
  useEffect(() => {
    setRequested(false);
  }, [computedAt, serverRunning, lastRunEndedAt]);

  const view = lessonEvalView(imp, mergeInto, requested);
  const similar: any[] = Array.isArray(imp?.similarLessons) ? imp.similarLessons : [];

  const run = async () => {
    if (view.kind === 'running') return;
    setError(null);
    setRequested(true);
    try {
      const res: any = await api.runSkillImprovementEvals(
        projectId,
        imp.skillId,
        imp.id,
        mergeInto,
      );
      if (res?.status !== 'running') {
        setRequested(false);
        onChanged?.();
      }
    } catch (err: any) {
      setRequested(false);
      setError(err?.message || String(err));
    }
  };

  const runLabel = view.kind === 'none' || view.kind === 'no_evals' ? 'Run evals' : 'Re-run evals';

  return (
    <div
      className="mt-2 rounded-md border border-gray-800 bg-gray-900/50 px-2 py-1.5 space-y-1.5"
      data-testid={`lesson-eval-evidence-${imp.id}`}
    >
      <div className="flex flex-wrap items-center gap-2">
        <FlaskConical size={11} className="text-gray-400" />
        <span className="text-[10px] font-medium text-gray-300">Eval evidence</span>
        {similar.length && view.kind !== 'no_evals' ? (
          <label className="flex items-center gap-1 text-[10px] text-gray-500">
            Compare as
            <select
              value={mergeInto ?? ''}
              onChange={(e) => setMergeInto(e.target.value || null)}
              className="rounded border border-gray-700 bg-gray-900 px-1 py-0.5 text-[10px] text-gray-200"
              data-testid={`lesson-eval-merge-${imp.id}`}
            >
              <option value="">a new lesson</option>
              {similar.map((s) => (
                <option key={s.lessonId} value={s.lessonId}>
                  merged into {s.lessonId}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        {canReview && view.kind !== 'no_evals' ? (
          <button
            type="button"
            disabled={view.kind === 'running'}
            onClick={run}
            className="ml-auto inline-flex items-center gap-1 rounded border border-gray-700 px-2 py-0.5 text-[10px] text-gray-200 hover:bg-gray-800 disabled:opacity-40"
            data-testid={`lesson-eval-run-${imp.id}`}
          >
            {view.kind === 'running' ? <Loader2 size={10} className="animate-spin" /> : null}
            {view.kind === 'running' ? 'Running' : runLabel}
          </button>
        ) : null}
      </div>

      {view.kind === 'no_evals' ? (
        <p className="text-[11px] text-gray-400" data-testid={`lesson-eval-none-${imp.id}`}>
          {NO_EVALS_TEXT}{' '}
          {onAddEvals ? (
            <button
              type="button"
              onClick={onAddEvals}
              className="text-indigo-400 hover:text-indigo-300"
            >
              Add evals with Skill Builder
            </button>
          ) : null}
        </p>
      ) : null}

      {view.kind === 'none' ? (
        <p className="text-[11px] text-gray-500">
          Runs this skill&apos;s evals with and without the lesson. Approval does not wait for it.
        </p>
      ) : null}

      {view.kind === 'running' ? (
        <p className="text-[11px] text-gray-400">
          Running the evals with and without this lesson. This can take a few minutes.
        </p>
      ) : null}

      {view.kind === 'stale' ? (
        <p className="text-[11px] text-amber-300" data-testid={`lesson-eval-stale-${imp.id}`}>
          {view.text}
        </p>
      ) : null}

      {view.kind === 'failed' ? (
        <p
          className="text-[11px] text-red-300 break-words"
          data-testid={`lesson-eval-failed-${imp.id}`}
        >
          Could not run the evals: {view.error}
        </p>
      ) : null}

      {view.kind === 'complete' ? (
        <div className="space-y-1" data-testid={`lesson-eval-result-${imp.id}`}>
          {view.regressions.length ? (
            <div
              className="rounded border border-red-800/70 bg-red-950/40 px-2 py-1"
              data-testid={`lesson-eval-regressions-${imp.id}`}
            >
              <p className="text-[11px] font-medium text-red-200">
                Passed without the lesson, failed with it:
              </p>
              <p className="text-[11px] text-red-100 font-mono break-words">
                {view.regressions.join(', ')}
              </p>
            </div>
          ) : null}
          <p className="text-[11px] text-gray-200">{view.countsText}</p>
          {view.newlyPassing.length ? (
            <p className="text-[11px] text-gray-400">
              Failed without, passed with: {view.newlyPassing.join(', ')}
            </p>
          ) : null}
          {view.notRun.length ? (
            <p className="text-[11px] text-amber-300" data-testid={`lesson-eval-notrun-${imp.id}`}>
              Did not run (the call failed), not counted: {view.notRun.join(', ')}
            </p>
          ) : null}
          <ul className="space-y-0.5">
            {view.cases.map((c) => (
              <li
                key={c.evalId}
                className={`text-[10px] font-mono ${c.regression ? 'text-red-300' : 'text-gray-500'}`}
              >
                {c.evalId}: {verdictText(c.without)} without, {verdictText(c.with)} with
              </li>
            ))}
          </ul>
          <p className="text-[10px] text-gray-500">
            {LESSON_EVAL_NOISE_NOTE}
            {view.computedAt
              ? ` Ran ${formatDateTime(view.computedAt, { dateStyle: 'short', timeStyle: 'short' })}.`
              : ''}
          </p>
        </div>
      ) : null}

      {error ? (
        <p role="alert" className="text-[11px] text-red-400 break-words">
          {error}
        </p>
      ) : null}
    </div>
  );
}

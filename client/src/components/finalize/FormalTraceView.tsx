import { useState } from 'react';
import { AlertTriangle, FileText } from 'lucide-react';
import {
  FORMAL_STATE_HEADLINE,
  collapseFormalValue,
  formatFormalChange,
  type FormalTraceChange,
  type FormalTraceFailure,
  type FormalTraceView as FormalTraceViewData,
} from '@shared/utils/formalTrace';

function ChangeLine({ change }: { change: FormalTraceChange }) {
  const [expanded, setExpanded] = useState(false);
  const full = formatFormalChange(change);
  const { text, collapsed } = collapseFormalValue(full);
  return (
    <li className="whitespace-pre-wrap break-words" data-testid="formal-trace-change">
      {expanded || !collapsed ? full : text}
      {collapsed ? (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="ml-2 text-[10px] text-sky-400 hover:text-sky-300"
        >
          {expanded ? 'Show less' : 'Show more'}
        </button>
      ) : null}
    </li>
  );
}

function Failure({ failure }: { failure: FormalTraceFailure }) {
  const tone = failure.state === 'violation' ? 'text-red-300' : 'text-amber-300';
  return (
    <section
      className="rounded-lg border border-gray-800 bg-gray-900/60 p-3"
      data-testid="formal-trace-failure"
      data-state={failure.state}
    >
      <p className={`flex items-center gap-1.5 text-[11px] font-semibold ${tone}`}>
        <AlertTriangle size={12} />
        {FORMAL_STATE_HEADLINE[failure.state]}
        {failure.rule ? (
          <code className="ml-1 rounded bg-gray-800 px-1.5 py-0.5 text-[10px] font-normal text-gray-300">
            {failure.rule}
          </code>
        ) : null}
      </p>
      <p className="mt-1 text-sm text-gray-100" data-testid="formal-trace-rule">
        {failure.ruleText}
      </p>
      <p className="mt-1 font-mono text-[10px] text-gray-500">
        {failure.model}/{failure.config}
      </p>
      {failure.steps.length > 0 ? (
        <ol className="mt-3 space-y-2" data-testid="formal-trace-steps">
          {failure.steps.map((s) => (
            <li key={s.step} className="font-mono text-[11px]">
              <p className="text-gray-200">
                <span className="text-gray-500">Step {s.step}</span> · {s.action}
              </p>
              {s.changes.length === 0 ? (
                <p className="pl-4 text-gray-500">No variables changed</p>
              ) : (
                <ul className="pl-4 text-gray-400">
                  {s.changes.map((c) => (
                    <ChangeLine key={c.name} change={c} />
                  ))}
                </ul>
              )}
            </li>
          ))}
        </ol>
      ) : null}
      {failure.ending ? (
        <p className="mt-2 font-mono text-[11px] text-gray-400">{failure.ending}</p>
      ) : null}
      {failure.notes.length > 0 ? (
        <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap rounded bg-gray-950 p-2 font-mono text-[10px] text-gray-500">
          {failure.notes.join('\n')}
        </pre>
      ) : null}
    </section>
  );
}

/**
 * A failed formal-verify check: the broken rule in words, then the
 * counterexample's numbered steps with only the variables that changed.
 */
export default function FormalTraceView({
  trace,
  onShowRawLog,
}: {
  trace: FormalTraceViewData;
  onShowRawLog?: () => void;
}) {
  return (
    <div className="space-y-3" data-testid="formal-trace-view">
      {trace.failures.map((f) => (
        <Failure key={`${f.model}/${f.config}`} failure={f} />
      ))}
      {trace.problems.length > 0 ? (
        <ul className="space-y-1 text-[11px] text-amber-300" data-testid="formal-trace-problems">
          {trace.problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      ) : null}
      {onShowRawLog ? (
        <button
          type="button"
          onClick={onShowRawLog}
          className="flex items-center gap-1 text-[11px] text-sky-400 hover:text-sky-300"
        >
          <FileText size={12} />
          View raw log
        </button>
      ) : null}
    </div>
  );
}

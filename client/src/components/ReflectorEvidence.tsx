const REFLECTOR_TRIGGER_TEXT: Record<string, string> = {
  fix_no_progress: 'Finalize fix rounds made no progress',
  repeated_review_finding: 'A review finding came back in a later round',
  qa_finding: 'QA filed a finding against this work',
};

/** Why the reflector proposed a change. All text is untrusted and rendered plain. */
export default function ReflectorEvidence({
  id,
  evidence,
  kind = 'lesson',
}: {
  id: string;
  evidence: any;
  kind?: 'lesson' | 'memory';
}) {
  const injected: string[] = Array.isArray(evidence.injectedLessonIds)
    ? evidence.injectedLessonIds
    : [];
  const injectedMemory: string[] = Array.isArray(evidence.injectedMemoryIds)
    ? evidence.injectedMemoryIds
    : [];
  return (
    <div
      className="mt-2 rounded-md border border-violet-900/50 bg-violet-950/20 px-2 py-1.5 space-y-1"
      data-testid={`reflector-evidence-${id}`}
    >
      <p className="text-[10px] text-violet-300/90">
        {REFLECTOR_TRIGGER_TEXT[evidence.triggerKind] ?? evidence.triggerKind}
        {typeof evidence.fixRoundCount === 'number'
          ? ` · ${evidence.fixRoundCount} fix round${evidence.fixRoundCount === 1 ? '' : 's'}`
          : ''}
        {injected.length ? ` · lessons in the session: ${injected.join(', ')}` : ''}
        {injectedMemory.length ? ` · memory in the session: ${injectedMemory.join(', ')}` : ''}
      </p>
      {evidence.enforceable ? (
        <p className="text-[11px] text-amber-300" data-testid={`reflector-enforceable-${id}`}>
          This looks catchable by a lint rule, type or test. Prefer adding that check and rejecting
          the {kind === 'memory' ? 'memory change' : 'lesson'}.
          {evidence.checkSuggestion ? ` Suggested check: ${evidence.checkSuggestion}` : ''}
        </p>
      ) : null}
      {evidence.summary ? (
        <p className="text-[11px] text-gray-400 whitespace-pre-wrap break-words">
          {evidence.summary}
        </p>
      ) : null}
      {evidence.traceExcerpt ? (
        <div>
          <p className="text-[10px] text-gray-500">
            Based on this part of the session
            {evidence.traceExcerptFound === false ? ' (not found in the trace it was shown)' : ''}:
          </p>
          <pre className="text-[11px] text-gray-300 whitespace-pre-wrap break-words bg-gray-900/70 rounded px-1.5 py-1">
            {evidence.traceExcerpt}
          </pre>
        </div>
      ) : null}
    </div>
  );
}

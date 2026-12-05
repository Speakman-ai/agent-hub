import { useEffect, useState } from 'react';
import { MessageSquareQuote } from 'lucide-react';
import { api } from '../utils/api';
import {
  buildPullIntentView,
  type PullIntentRecord,
  type PullIntentView,
} from '@shared/utils/pullIntentView';

/**
 * What the agent behind a native PR was asked to do, shown above the diff so a
 * reviewer can judge the change against its request. Renders nothing when the
 * PR has no authoring session.
 */
export function PullIntentPanel({
  projectId,
  prNumber,
  onOpenSession,
  className = '',
}: {
  projectId: string | null | undefined;
  prNumber: number | null | undefined;
  onOpenSession?: (agentId: string, sessionId: string) => void;
  className?: string;
}) {
  const [view, setView] = useState<PullIntentView | null>(null);
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    setView(null);
    setExpanded(false);
    if (!projectId || !prNumber) return;
    let cancelled = false;
    api
      .getPullIntent(projectId, prNumber)
      .then((res: { intent?: PullIntentRecord | null } | null) => {
        if (!cancelled) setView(res?.intent ? buildPullIntentView(res.intent) : null);
      })
      .catch(() => {
        if (!cancelled) setView(null);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, prNumber]);

  if (!view) return null;
  const text = expanded ? view.prompt : view.preview;

  return (
    <section
      className={`bg-gray-900/40 px-4 py-3 ${className}`}
      aria-label="Request behind this pull request"
      data-testid="pr-intent-panel"
    >
      <div className="flex items-center gap-2 mb-2 flex-wrap">
        <MessageSquareQuote size={16} className="text-sky-300 flex-shrink-0" aria-hidden />
        <h2 className="text-sm font-semibold text-gray-200">Intent</h2>
        <span className="text-xs text-gray-400 min-w-0 truncate">{view.heading}</span>
        {onOpenSession ? (
          <button
            type="button"
            onClick={() => onOpenSession(view.agentId, view.sessionId)}
            className="ml-auto text-xs text-blue-400 hover:text-blue-300 hover:underline"
            data-testid="pr-intent-open-session"
          >
            Open session
          </button>
        ) : null}
      </div>
      {text ? (
        <pre
          className="whitespace-pre-wrap break-words font-sans text-sm text-gray-200 bg-gray-950/60 border border-gray-800 rounded-md px-3 py-2"
          data-testid="pr-intent-prompt"
        >
          {text}
        </pre>
      ) : null}
      {view.collapsible ? (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="mt-1 text-xs text-blue-400 hover:text-blue-300 hover:underline"
          aria-expanded={expanded}
          data-testid="pr-intent-toggle"
        >
          {expanded ? 'Show less' : 'Show full prompt'}
        </button>
      ) : null}
      {view.footnote ? <p className="mt-1 text-xs text-gray-500">{view.footnote}</p> : null}
    </section>
  );
}

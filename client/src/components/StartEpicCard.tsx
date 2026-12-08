import { useCallback, useEffect, useRef, useState } from 'react';
import { Rocket, AlertCircle, CheckCircle2 } from 'lucide-react';
import { api } from '../utils/api';
import { SESSION_UPDATED_WINDOW_EVENT } from '../utils/sessionUpdatedEvent';
import { epicPlanningOn, keepPlanningAnswerText } from '@shared/utils/epicPlanning';
import type { AskBlock } from '@shared/utils/extractAskBlocks';

/**
 * Replaces the generic picker for the Epic mode "Start the epic?" question.
 * Start epic turns planning off and starts the linked epic in this session
 * through the server, so it never depends on the agent reading an answer.
 */
export default function StartEpicCard({
  sessionId,
  ask,
  submitted,
  onSubmit,
}: {
  sessionId?: string | null;
  ask: AskBlock;
  submitted?: boolean;
  onSubmit?: (text: string) => void;
}) {
  const [session, setSession] = useState<any>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Bumped by every write to `session`; a GET only lands if nothing newer
  // arrived after it was sent.
  const version = useRef(0);

  const applySession = useCallback((row: any) => {
    version.current += 1;
    setSession((prev: any) => (prev ? { ...prev, ...row } : row));
  }, []);

  useEffect(() => {
    if (!sessionId) return;
    const sent = ++version.current;
    api
      .getSession(sessionId)
      .then((row) => {
        if (version.current === sent) setSession(row);
      })
      .catch(() => {});
  }, [sessionId, submitted]);

  // The Planning toggle, another client, or the chat answer can start or
  // pause the epic while this card is on screen.
  useEffect(() => {
    if (!sessionId) return;
    const onUpdate = (event: Event) => {
      const row = (event as CustomEvent).detail?.session;
      if (row?.id === sessionId) applySession(row);
    };
    window.addEventListener(SESSION_UPDATED_WINDOW_EVENT, onUpdate);
    return () => window.removeEventListener(SESSION_UPDATED_WINDOW_EVENT, onUpdate);
  }, [sessionId, applySession]);

  const running = !!session && !epicPlanningOn(session);

  async function start() {
    if (!sessionId || pending) return;
    setPending(true);
    setError(null);
    try {
      const result = await api.startSessionEpic(sessionId);
      if (result?.session) applySession(result.session);
    } catch (err: any) {
      setError(err?.message || 'The epic did not start');
    } finally {
      setPending(false);
    }
  }

  return (
    <div
      data-testid="start-epic-card"
      data-ask-id={ask.askId}
      className="border border-cyan-700/50 bg-cyan-950/20 rounded-lg overflow-hidden"
    >
      <div className="flex items-center gap-2 px-3 py-2 bg-cyan-900/30 border-b border-cyan-700/40">
        <Rocket size={14} className="text-cyan-300" />
        <span className="text-xs font-medium text-cyan-100">
          {running ? 'Epic running' : 'Epic ready to start'}
        </span>
      </div>
      <div className="px-3 py-3 space-y-2">
        {running ? (
          <p className="flex items-center gap-1.5 text-sm text-gray-200">
            <CheckCircle2 size={14} className="text-emerald-400" />
            Planning is off. This session manages the epic and its first phase is running.
          </p>
        ) : (
          <>
            <p className="text-sm text-gray-200">
              Starting turns planning off and runs the first phase. This session stays in Epic mode
              and manages the epic.
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                data-testid="start-epic-button"
                disabled={!sessionId || pending}
                onClick={() => void start()}
                className="inline-flex items-center gap-1.5 text-sm font-medium px-3 py-1.5 rounded-md bg-cyan-600 hover:bg-cyan-500 text-white disabled:opacity-60"
              >
                <Rocket size={14} />
                {pending ? 'Starting…' : 'Start epic'}
              </button>
              {!submitted && onSubmit && (
                <button
                  type="button"
                  data-testid="keep-planning-button"
                  disabled={pending}
                  onClick={() => onSubmit(keepPlanningAnswerText(ask))}
                  className="text-sm px-3 py-1.5 rounded-md border border-gray-700 text-gray-300 hover:bg-gray-800 disabled:opacity-60"
                >
                  Keep planning
                </button>
              )}
            </div>
          </>
        )}
        {error && (
          <p role="alert" className="flex items-start gap-1.5 text-xs text-red-300">
            <AlertCircle size={13} className="mt-0.5 flex-shrink-0" />
            {error}
          </p>
        )}
      </div>
    </div>
  );
}

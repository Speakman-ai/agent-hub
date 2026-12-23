import { useCallback, useEffect, useRef, useState } from 'react';

type ShowAgentBrowser = (opts?: {
  auto?: boolean;
}) => Promise<{ ok: true } | { ok: false; error: string }>;

/** A use this recent is happening now, whatever the running state says (it lags after a reload). */
const FRESH_MS = 5_000;
/** The editor reports ready before its extension connects, so a refused open is tried again. */
export const RETRY_MS = 1_000;

interface Ask {
  seq: number;
  at: number;
  /** A sign-in waits for the person: show it even if this turn already did. */
  force: boolean;
}

/**
 * Code has no pane beside the editor, so when the agent uses its own browser
 * the live view opens in the editor's Browser tab instead. `note` records
 * each use; it is shown once the session's editor is on screen, as long as
 * the turn still runs. The desktop app decides how often within a turn.
 */
export function useAgentBrowserInCode({
  show,
  sessionId,
  running,
}: {
  show: ShowAgentBrowser | null;
  sessionId: string | null;
  running: boolean;
}) {
  const [asks, setAsks] = useState<Record<string, Ask>>({});
  const handled = useRef<Record<string, number>>({});
  const last = useRef({ sessionId, running });
  const ask = sessionId ? asks[sessionId] : undefined;

  useEffect(() => {
    const newTurn = last.current.sessionId === sessionId && !last.current.running && running;
    last.current = { sessionId, running };
    if (!sessionId || !ask || handled.current[sessionId] === ask.seq) return;
    if ((newTurn || !running) && Date.now() - ask.at > FRESH_MS) {
      // Left over from a turn that ended before the editor was on screen.
      handled.current[sessionId] = ask.seq;
      return;
    }
    if (!show) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let warned = false;
    const attempt = async () => {
      const result = await show({ auto: !ask.force }).catch((err: unknown) => ({
        ok: false as const,
        error: err instanceof Error ? err.message : String(err),
      }));
      if (result.ok) {
        handled.current[sessionId] = Math.max(handled.current[sessionId] ?? 0, ask.seq);
        return;
      }
      if (!warned) console.warn('[code-view] the Agent browser did not open:', result.error);
      warned = true;
      // Pending until it opens, the turn ends, or the editor leaves the screen.
      if (stopped || (!running && Date.now() - ask.at > FRESH_MS)) return;
      timer = setTimeout(() => void attempt(), RETRY_MS);
    };
    void attempt();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [show, sessionId, ask, running]);

  return useCallback((sid: string, opts?: { force?: boolean }) => {
    setAsks((prev) => {
      const before = prev[sid];
      // A sign-in not shown yet stays one when more activity follows it.
      const pendingForce = !!before?.force && handled.current[sid] !== before.seq;
      return {
        ...prev,
        [sid]: {
          seq: (before?.seq ?? 0) + 1,
          at: Date.now(),
          force: opts?.force === true || pendingForce,
        },
      };
    });
  }, []);
}

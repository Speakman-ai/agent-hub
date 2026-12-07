import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { Globe, Loader2 } from 'lucide-react';
import {
  CHROME_CONNECT_REQUESTED_EVENT,
  CHROME_CONNECT_RESOLVED_EVENT,
  INITIAL_CHROME_CONNECT_CARD,
  chromeConnectCardPolls,
  chromeConnectHubUrl,
  chromeConnectSteps,
  isTerminalChromeConnectError,
  reduceChromeConnectCard,
} from '@shared/utils/chromeConnect';
import { api } from '../utils/api';
import { getServerBase } from '../utils/connection';

/** App re-dispatches `chrome_connect_requested` / `chrome_connect_resolved` WS frames on this event. */
export const CHROME_CONNECT_WS_EVENT = 'agenthub:chrome-connect';

/** How often an open card rechecks whether the owner's Chrome connected. */
export const CHROME_CONNECT_POLL_MS = 5_000;

/**
 * "Connect your Chrome": the agent's turn is parked until the session
 * owner's Chrome extension dials in to this Hub. Shows how to install and
 * sign in, the live connection state, and Cancel. Closes when the server
 * says the wait ended (connected, cancelled here or elsewhere, Stop, timeout).
 *
 * The server does not replay a request event the socket missed, so the card
 * rereads its state whenever the socket (re)connects (`wsConnected`).
 */
export default function ChromeConnectCard({
  sessionId,
  wsConnected = true,
}: {
  sessionId: string;
  wsConnected?: boolean;
}) {
  const [state, dispatch] = useReducer(reduceChromeConnectCard, INITIAL_CHROME_CONNECT_CARD);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ sessionId: string; text: string } | null>(null);
  const seq = useRef(0);
  const current = useRef(sessionId);
  current.current = sessionId;

  const load = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const data = await api.getChromeConnect(sessionId);
      if (mine === seq.current) dispatch({ type: 'loaded', sessionId, data });
    } catch (err) {
      if (mine !== seq.current) return;
      dispatch({ type: 'failed', sessionId, terminal: isTerminalChromeConnectError(err) });
    }
  }, [sessionId]);

  useEffect(() => {
    dispatch({ type: 'session', sessionId });
    void load();
  }, [sessionId, load]);

  // Requests raised while the socket was down are only seen by reading again.
  const wasConnected = useRef(wsConnected);
  useEffect(() => {
    if (wsConnected && !wasConnected.current) void load();
    wasConnected.current = wsConnected;
  }, [wsConnected, load]);

  useEffect(() => {
    const onEvent = (e: Event) => {
      const data = (e as CustomEvent).detail as Record<string, unknown> | null;
      if (!data || data.sessionId !== sessionId) return;
      if (data.type === CHROME_CONNECT_RESOLVED_EVENT && typeof data.requestId === 'string') {
        seq.current++;
        dispatch({ type: 'ended', sessionId, requestId: data.requestId });
      } else if (data.type === CHROME_CONNECT_REQUESTED_EVENT) {
        void load();
      }
    };
    const onReconnect = () => void load();
    window.addEventListener(CHROME_CONNECT_WS_EVENT, onEvent);
    window.addEventListener('agenthub:ws_reconnected', onReconnect);
    return () => {
      window.removeEventListener(CHROME_CONNECT_WS_EVENT, onEvent);
      window.removeEventListener('agenthub:ws_reconnected', onReconnect);
    };
  }, [sessionId, load]);

  const polls = state.sessionId === sessionId && chromeConnectCardPolls(state);
  useEffect(() => {
    if (!polls) return;
    const timer = setInterval(() => void load(), CHROME_CONNECT_POLL_MS);
    return () => clearInterval(timer);
  }, [polls, load]);

  const data = state.sessionId === sessionId ? state.data : null;
  const request = data?.request ?? null;
  if (!request) return null;

  const hubUrl = chromeConnectHubUrl(data, getServerBase() || window.location.origin);
  const cancel = async () => {
    // Bound to the session and request the button was pressed for, so an
    // answer arriving after a session switch touches only that request.
    const target = { sessionId, requestId: request.requestId };
    setBusy(true);
    setError(null);
    try {
      await api.cancelChromeConnect(target.sessionId, target.requestId);
      dispatch({ type: 'ended', ...target });
    } catch (err) {
      if (current.current === target.sessionId) {
        setError({
          sessionId: target.sessionId,
          text: err instanceof Error ? err.message : 'Could not cancel.',
        });
        void load();
      }
    } finally {
      setBusy(false);
    }
  };
  const errorText = error?.sessionId === sessionId ? error.text : null;

  return (
    <div className="mx-3 mb-2" data-testid="chrome-connect-card">
      <div
        role="alert"
        className="rounded-md border border-sky-600/50 bg-sky-950/40 px-3 py-2.5 text-sm"
      >
        <div className="flex items-start gap-2">
          <Globe size={16} className="mt-0.5 shrink-0 text-sky-400" />
          <div className="min-w-0 flex-1 space-y-2">
            <div className="font-medium text-sky-100">Connect your Chrome</div>
            {request.reason && (
              <p className="whitespace-pre-wrap break-words text-xs text-sky-100/80">
                The agent wants your own Chrome: {request.reason}
              </p>
            )}
            <ol className="list-decimal space-y-1 pl-4 text-xs text-sky-100/90">
              {chromeConnectSteps(hubUrl).map((step) => (
                <li key={step} className="break-words">
                  {step}
                </li>
              ))}
            </ol>
            <div
              className="flex items-center gap-1.5 text-xs text-sky-200"
              data-testid="chrome-connect-status"
            >
              {data?.connected ? (
                'Your Chrome is connected. Resuming the agent.'
              ) : (
                <>
                  <Loader2 size={12} className="animate-spin" />
                  Waiting for your Chrome to connect. Nothing connects until you sign in from the
                  extension.
                </>
              )}
            </div>
            {errorText && <p className="text-xs text-red-300">{errorText}</p>}
            <div>
              <button
                type="button"
                onClick={cancel}
                disabled={busy}
                className="rounded border border-sky-700/60 px-2.5 py-1 text-xs text-sky-100 hover:bg-sky-900/50 disabled:opacity-50"
                data-testid="chrome-connect-cancel"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

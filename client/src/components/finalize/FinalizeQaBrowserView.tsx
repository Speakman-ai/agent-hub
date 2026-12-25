import { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import {
  browserPaneFrameSrc,
  parseBrowserPaneFrameMime,
  type BrowserPaneFrame,
} from '@shared/utils/browserPaneInput';
import { FINALIZE_QA_TEXT } from '@shared/utils/finalizeQaProgress';
import { getFinalizeQaWatchWsUrl } from '../../utils/connection';

const RECONNECT_MS = 3_000;
const openSocket = (url: string) => new WebSocket(url);

/**
 * The browser the QA agent is testing in, live. View only: the socket takes no
 * input, so this has none to offer. The server moves on to the second attempt's
 * browser by itself.
 */
export default function FinalizeQaBrowserView({
  sessionId,
  webSocketFactory = openSocket,
}: {
  sessionId: string;
  webSocketFactory?: (url: string) => WebSocket;
}) {
  const [frame, setFrame] = useState<Pick<BrowserPaneFrame, 'data' | 'mime'> | null>(null);
  const [path, setPath] = useState<string | null>(null);

  useEffect(() => {
    let stopped = false;
    let socket: WebSocket | null = null;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const connect = () => {
      const ws = webSocketFactory(getFinalizeQaWatchWsUrl(sessionId));
      socket = ws;
      ws.onopen = () => ws.send(JSON.stringify({ type: 'attach', maxWidth: 1280, maxHeight: 800 }));
      ws.onmessage = (event) => {
        if (stopped) return;
        let msg: any;
        try {
          msg = JSON.parse(String(event.data));
        } catch {
          return;
        }
        if (msg?.type === 'frame' && typeof msg.data === 'string') {
          setFrame({ data: msg.data, mime: parseBrowserPaneFrameMime(msg.mime) });
          setPath(typeof msg.url === 'string' ? msg.url : null);
        } else if (msg?.type === 'state' && msg.status !== 'live') {
          setFrame(null);
          setPath(null);
        }
      };
      ws.onclose = () => {
        if (stopped) return;
        setFrame(null);
        retry = setTimeout(connect, RECONNECT_MS);
      };
    };
    connect();
    return () => {
      stopped = true;
      clearTimeout(retry);
      socket?.close();
    };
  }, [sessionId, webSocketFactory]);

  return (
    <figure
      className="overflow-hidden rounded border border-slate-700/60 bg-black"
      data-testid="finalize-qa-watch"
    >
      {frame ? (
        <img
          src={browserPaneFrameSrc(frame)}
          alt={FINALIZE_QA_TEXT.watchFrame}
          className="block w-full"
          draggable={false}
          data-testid="finalize-qa-watch-frame"
        />
      ) : (
        <div className="flex aspect-[16/10] items-center justify-center gap-2 px-4 text-center text-xs text-slate-500">
          <Loader2 size={14} className="shrink-0 animate-spin" />
          {FINALIZE_QA_TEXT.watchWaiting}
        </div>
      )}
      <figcaption className="flex items-center gap-2 border-t border-slate-800 bg-slate-950 px-2 py-1 text-[11px] text-slate-500">
        <span className="min-w-0 flex-1 truncate font-mono">{path ?? ''}</span>
        <span className="shrink-0">{FINALIZE_QA_TEXT.viewOnly}</span>
      </figcaption>
    </figure>
  );
}

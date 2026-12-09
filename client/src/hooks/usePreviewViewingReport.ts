import { useEffect } from 'react';
import type { RefObject } from 'react';
import {
  createPreviewViewingReporter,
  parsePreviewLocationMessage,
  previewRouteFromHref,
  type PreviewViewingPayload,
} from '@shared/utils/previewLocation';
import { getApiBase, getAuthHeaders } from '../utils/connection';
import { gatewayProjectHeaders } from '../utils/gatewayProject';

const SAME_ORIGIN_POLL_MS = 1500;

async function putViewing(sessionId: string, payload: PreviewViewingPayload): Promise<boolean> {
  const url = `${getApiBase()}/sessions/${encodeURIComponent(sessionId)}/preview/viewing`;
  try {
    const res = await fetch(url, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        ...getAuthHeaders(),
        ...gatewayProjectHeaders(url),
      },
      body: JSON.stringify(payload),
      keepalive: payload.route === null,
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Report the page the human is viewing in the preview iframe to the Hub, so
 * the agent knows what "this page" is. The preview proxy's location script
 * posts the iframe URL to this window; a same-origin iframe is also read
 * directly, in case the app's CSP blocked that script. Delivery and retries
 * are the shared reporter's; the report is cleared when the iframe goes away.
 */
export function usePreviewViewingReport(
  sessionId: string | null | undefined,
  iframeRef: RefObject<HTMLIFrameElement | null>,
  active: boolean,
): void {
  useEffect(() => {
    if (!active || !sessionId) return undefined;
    const reporter = createPreviewViewingReporter({
      send: (payload) => putViewing(sessionId, payload),
    });
    const onMessage = (event: MessageEvent) => {
      const frame = iframeRef.current?.contentWindow;
      if (!frame || event.source !== frame) return;
      const loc = parsePreviewLocationMessage(event.data);
      if (loc) reporter.report(loc);
    };
    window.addEventListener('message', onMessage);
    const poll = setInterval(() => {
      const frame = iframeRef.current?.contentWindow;
      if (!frame) return;
      let href: string;
      let title: string | null = null;
      try {
        href = frame.location.href;
        title = frame.document?.title || null;
      } catch {
        return; // Cross-origin: the location script reports instead.
      }
      const route = previewRouteFromHref(href);
      if (route) reporter.report({ route, title });
    }, SAME_ORIGIN_POLL_MS);
    return () => {
      window.removeEventListener('message', onMessage);
      clearInterval(poll);
      reporter.dispose();
    };
  }, [active, sessionId, iframeRef]);
}

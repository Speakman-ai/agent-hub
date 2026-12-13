import { useState } from 'react';
import { Globe, Loader2 } from 'lucide-react';
import {
  previewLocalUrlForCodeView,
  previewUrlForCodeView,
  resolvePreviewBrowsingOrigin,
} from '../utils/sessionPreviewState';
import { fetchPreviewRouting } from '../utils/previewRouting';
import {
  sessionActionControlClass,
  type SessionActionControlVariant,
} from '../utils/sessionActionMenu';

type OpenResult = { ok: true } | { ok: false; error: string };

/**
 * Session action for the desktop Code view: show the editor's Browser tab.
 * With a running preview it opens that address; otherwise it shows the tab
 * (empty when nothing has opened in it) so the person can type one.
 */
export default function CodeViewOpenBrowserButton({
  variant = 'toolbar',
  previewEvent,
  openUrl,
  showBrowser,
  onError,
}: {
  variant?: SessionActionControlVariant;
  previewEvent: unknown;
  openUrl:
    | ((url: string, opts?: { focus?: boolean; localUrl?: string }) => Promise<OpenResult>)
    | null;
  showBrowser: () => Promise<OpenResult>;
  onError?: (message: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const running = !!previewEvent && (previewEvent as { kind?: unknown }).kind === 'preview';

  const open = async () => {
    setBusy(true);
    try {
      let result: OpenResult | null = null;
      if (running && openUrl) {
        const routing = await fetchPreviewRouting();
        const url = previewUrlForCodeView(previewEvent, {
          origin: resolvePreviewBrowsingOrigin(),
          ...routing,
        });
        if (url) {
          const localUrl = previewLocalUrlForCodeView(previewEvent) ?? undefined;
          result = await openUrl(url, { focus: true, localUrl });
        }
      }
      if (!result) result = await showBrowser();
      if (!result.ok) onError?.(result.error);
    } finally {
      setBusy(false);
    }
  };

  return (
    <button
      type="button"
      onClick={() => void open()}
      disabled={busy}
      title={
        running
          ? 'Show the running app in the editor Browser tab'
          : 'Show the editor Browser tab and type an address, such as localhost:4200'
      }
      className={sessionActionControlClass(
        variant,
        variant === 'menu'
          ? 'text-sky-200'
          : 'font-medium text-sky-200 hover:text-white border-sky-700/60 bg-sky-950/40 hover:bg-sky-900/50 disabled:opacity-50',
      )}
      data-testid="code-view-open-browser-button"
      // The tour's browser step points here only while the running app is
      // there to show; the editor's Browser tab itself is not in this page.
      data-tour={variant === 'toolbar' && running ? 'code-browser' : undefined}
    >
      {busy ? <Loader2 size={14} className="animate-spin" /> : <Globe size={14} />}
      Open browser
    </button>
  );
}

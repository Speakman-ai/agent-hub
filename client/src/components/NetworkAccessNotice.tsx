import { workbenchOverlay } from './codeview/workbenchOverlay';
import { useEffect, useState } from 'react';
import { api } from '../utils/api';

/**
 * One-time notice on the desktop app after the update that put network
 * access behind pairing. Other devices stop working until they enter the
 * pairing token, so the owner needs to hear about it without visiting Settings.
 */
export default function NetworkAccessNotice() {
  const [show, setShow] = useState(false);

  useEffect(() => {
    let cancelled = false;
    api
      .getLocalNetwork()
      .then((s) => {
        if (!cancelled) setShow(s.upgradeNoticePending);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  if (!show) return null;

  function dismiss() {
    setShow(false);
    void api.updateLocalNetwork({ dismissUpgradeNotice: true }).catch(() => {});
  }

  return (
    <div
      {...workbenchOverlay}
      role="status"
      className="fixed bottom-4 right-4 z-50 max-w-sm space-y-2 rounded-lg border border-amber-800 bg-gray-900 p-3 text-sm text-amber-200 shadow-lg"
    >
      <p>
        Your phone and other computers now need a pairing token to use this app. Get it in Settings,
        Network access.
      </p>
      <button
        type="button"
        onClick={dismiss}
        className="rounded-md border border-amber-700 px-2 py-1 text-xs hover:bg-amber-900/40"
      >
        Got it
      </button>
    </div>
  );
}

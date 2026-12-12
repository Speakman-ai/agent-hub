import { useCallback, useEffect, useState } from 'react';
import { AlertCircle, CalendarDays, CheckCircle2, Loader2, Mail, StickyNote } from 'lucide-react';
import {
  APPLE_APPS,
  automationDeniedHelp,
  type AppleAppId,
  type AppleAppStatus,
  type AppleAutomationBridge,
} from '@shared/utils/appleAutomation';

const ICONS: Record<AppleAppId, typeof Mail> = {
  notes: StickyNote,
  calendar: CalendarDays,
  mail: Mail,
};

const PURPOSE: Record<AppleAppId, string> = {
  notes: 'Agents can list, read, create and edit your notes. Locked notes stay unreadable.',
  calendar: 'Agents can read and change events on every calendar account added to this Mac.',
  mail: 'Agents can read recent mail and write drafts and replies. Sending asks you first.',
};

/** The desktop preload's Apple automation API; null outside the Mac app. */
export function appleAutomationBridge(): AppleAutomationBridge | null {
  if (typeof window === 'undefined') return null;
  return window.electronAPI?.appleAutomation ?? null;
}

function permissionLabel(status: AppleAppStatus | null) {
  if (!status) return 'Checking…';
  if (!status.installed) return 'Not installed';
  if (status.permission === 'granted') return 'Access allowed';
  if (status.permission === 'denied') return 'Access denied';
  return 'Not checked yet';
}

/**
 * One Apple app (Notes, Calendar or Mail) in Account > Connections. Shows
 * whether the app is on this Mac and whether macOS lets Agent Hub control it.
 * Check access sends one harmless Apple Event, which raises the macOS prompt
 * the first time.
 */
export function AppleAppConnectionCard({
  app,
  bridge,
  initialStatus,
}: {
  app: AppleAppId;
  bridge: AppleAutomationBridge;
  initialStatus: AppleAppStatus | null;
}) {
  const meta = APPLE_APPS.find((a) => a.id === app)!;
  const Icon = ICONS[app];
  const [status, setStatus] = useState<AppleAppStatus | null>(initialStatus);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => setStatus(initialStatus), [initialStatus]);

  const check = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await bridge.check(app);
      if (res.ok) setStatus(res.status);
      else setError(res.error);
    } catch (err: any) {
      setError(err?.message || String(err));
    } finally {
      setBusy(false);
    }
  }, [app, bridge]);

  const granted = status?.installed && status.permission === 'granted';
  const denied = status?.installed && status.permission === 'denied';
  const message = error ?? status?.error ?? null;

  return (
    <section className="bg-gray-800 rounded-xl p-4 space-y-3" aria-label={meta.name}>
      <div className="flex items-start justify-between gap-3">
        <div>
          <h4 className="text-sm font-medium text-gray-300 flex items-center gap-2">
            <Icon size={14} /> {meta.name}
          </h4>
          <p className="text-[11px] text-gray-500 mt-1 leading-relaxed">{PURPOSE[app]}</p>
        </div>
        <button
          type="button"
          onClick={check}
          disabled={busy || !status?.installed}
          className="shrink-0 inline-flex items-center gap-1 px-2.5 py-1 text-xs rounded border border-gray-700 text-gray-200 hover:bg-gray-700 disabled:opacity-50"
          aria-label={`Check access to ${meta.name}`}
        >
          {busy && <Loader2 size={12} className="animate-spin" />}
          Check access
        </button>
      </div>

      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
        <dt className="text-gray-500">App</dt>
        <dd className="text-gray-300">
          {!status ? 'Checking…' : status.installed ? 'Installed on this Mac' : 'Not installed'}
        </dd>
        <dt className="text-gray-500">Automation</dt>
        <dd
          className={
            granted
              ? 'text-emerald-300 flex items-center gap-1'
              : denied
                ? 'text-red-300'
                : 'text-gray-300'
          }
        >
          {granted && <CheckCircle2 size={12} />}
          {permissionLabel(status)}
        </dd>
      </dl>

      {busy && (
        <p className="text-[11px] text-gray-400">
          If macOS asks whether Agent Hub may control {meta.name}, click OK.
        </p>
      )}
      {!busy && message && (
        <div className="text-xs text-amber-300 bg-amber-500/10 border border-amber-500/30 rounded p-2 flex items-start gap-2">
          <AlertCircle size={14} className="flex-shrink-0 mt-0.5" />
          <span>{message}</span>
        </div>
      )}
      {!busy && denied && !message && (
        <p className="text-[11px] text-gray-400">{automationDeniedHelp(meta.name)}</p>
      )}
    </section>
  );
}

/** Notes, Calendar and Mail cards; renders nothing outside the Mac desktop app. */
export default function AppleConnectionsSection({
  bridge = appleAutomationBridge(),
}: {
  bridge?: AppleAutomationBridge | null;
}) {
  const [apps, setApps] = useState<AppleAppStatus[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!bridge) return;
    let cancelled = false;
    bridge
      .status()
      .then((res) => {
        if (cancelled) return;
        if (res.ok) setApps(res.apps);
        else setError(res.error);
      })
      .catch((err) => !cancelled && setError(err?.message || String(err)));
    return () => {
      cancelled = true;
    };
  }, [bridge]);

  if (!bridge) return null;
  return (
    <div className="space-y-3" aria-label="Apple apps on this Mac" role="group">
      <div>
        <h4 className="text-sm font-medium text-gray-300">Apps on this Mac</h4>
        <p className="text-[11px] text-gray-500 mt-1 leading-relaxed">
          Agents running on this Mac use these through the apple-notes, apple-calendar and
          apple-mail skills. Deleting and sending always ask you first.
        </p>
      </div>
      {error && <p className="text-xs text-red-300">{error}</p>}
      {APPLE_APPS.map((a) => (
        <AppleAppConnectionCard
          key={a.id}
          app={a.id}
          bridge={bridge}
          initialStatus={apps?.find((s) => s.app === a.id) ?? null}
        />
      ))}
    </div>
  );
}

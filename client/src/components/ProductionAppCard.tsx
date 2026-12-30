import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertCircle, Globe, Loader2, Play, Square } from 'lucide-react';
import {
  PRODUCTION_EMPTY,
  PRODUCTION_INTRO,
  PRODUCTION_NOT_PUBLIC,
  PRODUCTION_POLL_MS,
  PRODUCTION_TITLE,
  STOP_PRODUCTION_CONFIRM,
  ephemeralDataNote,
  productionActions,
  productionStateView,
  skippedStepsNote,
  type ProductionEnvironmentResponse,
  type ProductionTone,
} from '@shared/utils/productionEnvironment';
import { api } from '../utils/api';
import ProductionDeployList from './ProductionDeployList';

const TONE_CLASS: Record<ProductionTone, string> = {
  ok: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300',
  busy: 'border-blue-500/30 bg-blue-500/10 text-blue-200',
  error: 'border-red-500/30 bg-red-500/10 text-red-300',
  idle: 'border-gray-700 bg-gray-800/70 text-gray-300',
};
const BUTTON =
  'inline-flex min-h-[34px] items-center gap-1.5 rounded-md border px-3 text-sm disabled:cursor-not-allowed disabled:opacity-50';

/** The live app of a self-running project. Only rendered for such a project. */
export default function ProductionAppCard({
  projectId,
  canManage,
}: {
  projectId: string;
  canManage: boolean;
}) {
  const [data, setData] = useState<ProductionEnvironmentResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [logs, setLogs] = useState<string | null>(null);
  // Only the answer to the newest request is shown.
  const latest = useRef(0);

  const show = useCallback(async (request: () => Promise<ProductionEnvironmentResponse>) => {
    const seq = ++latest.current;
    try {
      const next = await request();
      if (seq !== latest.current) return;
      setData(next);
      setError(null);
    } catch (err: any) {
      if (seq === latest.current) setError(err?.message || 'Failed to load the production app');
    }
  }, []);

  useEffect(() => {
    const requests = latest;
    const load = () => show(() => api.getProductionApp(projectId));
    setData(null);
    setLogs(null);
    void load();
    const timer = setInterval(() => {
      if (!document.hidden) void load();
    }, PRODUCTION_POLL_MS);
    return () => {
      requests.current++;
      clearInterval(timer);
    };
  }, [projectId, show]);

  const act = async (request: () => Promise<ProductionEnvironmentResponse>) => {
    setBusy(true);
    setLogs(null);
    await show(request);
    setBusy(false);
    setConfirming(false);
  };

  const loadLogs = async () => {
    try {
      setLogs((await api.getProductionAppLogs(projectId)).logs || 'No output was kept.');
    } catch (err: any) {
      setError(err?.message || 'Failed to load the logs');
    }
  };

  const env = data?.environment ?? null;
  const view = env && productionStateView(env);
  const can = data ? productionActions(data) : null;
  const notes = env
    ? [ephemeralDataNote(env.ephemeralServices), skippedStepsNote(env.skippedSteps)].filter(
        (note) => note !== null,
      )
    : [];

  return (
    <section
      className="mb-4 rounded-lg border border-gray-800 bg-gray-900/55 p-4"
      data-testid="production-app"
    >
      <div className="flex flex-wrap items-center gap-2">
        <Globe size={16} className="text-sky-400" />
        <h2 className="text-base font-semibold text-gray-100">{PRODUCTION_TITLE}</h2>
        {view && (
          <span
            className={`rounded-md border px-2 py-0.5 text-[11px] font-medium ${TONE_CLASS[view.tone]}`}
            data-testid="production-app-state"
          >
            {view.label}
          </span>
        )}
      </div>
      <p className="mt-1 text-xs text-gray-500">{PRODUCTION_INTRO}</p>
      {error && (
        <p role="alert" className="mt-2 flex items-start gap-1.5 text-sm text-red-400">
          <AlertCircle size={14} className="mt-0.5 shrink-0" /> {error}
        </p>
      )}
      {!data && !error && <Loader2 size={14} className="mt-2 animate-spin text-gray-500" />}
      {data && !env && <p className="mt-2 text-sm text-gray-400">{PRODUCTION_EMPTY}</p>}
      {env && (
        <div className="mt-2 space-y-1 text-xs text-gray-400">
          <p>
            {[
              env.commit && `Commit ${env.commit.slice(0, 7)}`,
              `Size ${env.size}`,
              env.liveSince && `Live since ${new Date(env.liveSince).toLocaleString()}`,
              env.restarts > 0 && `Recent restarts: ${env.restarts}`,
            ]
              .filter(Boolean)
              .join(' · ')}
          </p>
          {env.detail && (
            <p className="break-words text-sm text-gray-300" data-testid="production-app-detail">
              {env.detail}
            </p>
          )}
          {notes.map((note) => (
            <p key={note} className="text-amber-300">
              {note}
            </p>
          ))}
          {data?.publicUrl ? (
            <p>
              <a
                href={data.publicUrl}
                target="_blank"
                rel="noreferrer"
                className="text-sky-300 underline"
                data-testid="production-app-url"
              >
                {data.publicUrl}
              </a>
            </p>
          ) : (
            env.state === 'live' && <p>{PRODUCTION_NOT_PUBLIC}</p>
          )}
        </div>
      )}
      {canManage && can && (
        <div className="mt-3 flex flex-wrap gap-2">
          {can.startLatest && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void act(() => api.startProductionApp(projectId, 'latest'))}
              className={`${BUTTON} border-sky-500/40 bg-sky-500/15 text-sky-100 hover:bg-sky-500/25`}
            >
              <Play size={14} /> Start latest commit
            </button>
          )}
          {can.startLast && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void act(() => api.startProductionApp(projectId, 'last'))}
              className={`${BUTTON} border-gray-700 text-gray-200 hover:bg-gray-800`}
            >
              <Play size={14} /> Start last version again
            </button>
          )}
          {can.stop && !confirming && (
            <button
              type="button"
              disabled={busy}
              onClick={() => setConfirming(true)}
              className={`${BUTTON} border-gray-700 text-gray-200 hover:bg-gray-800`}
            >
              <Square size={13} /> Stop
            </button>
          )}
          {can.logs && logs === null && (
            <button
              type="button"
              onClick={() => void loadLogs()}
              className={`${BUTTON} border-gray-700 text-gray-200 hover:bg-gray-800`}
            >
              Show logs
            </button>
          )}
        </div>
      )}
      {confirming && can?.stop && (
        <div
          role="alertdialog"
          aria-label={STOP_PRODUCTION_CONFIRM.title}
          className="mt-3 rounded-md border border-red-900/60 bg-red-950/20 p-3"
        >
          <p className="text-sm font-medium text-gray-100">{STOP_PRODUCTION_CONFIRM.title}</p>
          <p className="mt-1 text-xs text-gray-400">{STOP_PRODUCTION_CONFIRM.message}</p>
          <div className="mt-2 flex gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => void act(() => api.stopProductionApp(projectId))}
              className={`${BUTTON} border-red-600 bg-red-600 text-white hover:bg-red-500`}
            >
              {STOP_PRODUCTION_CONFIRM.action}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => setConfirming(false)}
              className={`${BUTTON} border-gray-700 text-gray-200 hover:bg-gray-800`}
            >
              Cancel
            </button>
          </div>
        </div>
      )}
      {logs !== null && (
        <pre
          className="mt-3 max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-md border border-gray-800 bg-gray-950 p-3 text-xs text-gray-300"
          data-testid="production-app-logs"
        >
          {logs}
        </pre>
      )}
      <ProductionDeployList
        projectId={projectId}
        canManage={canManage}
        canDeploy={env?.state === 'live'}
      />
    </section>
  );
}

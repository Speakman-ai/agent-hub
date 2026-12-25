import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertCircle, Boxes, Loader2, RotateCcw, Square } from 'lucide-react';
import {
  ENVIRONMENT_SWEEP_EMPTY,
  ENVIRONMENT_SWEEP_INTRO,
  ENVIRONMENT_SWEEP_TITLE,
  RUNNING_ENVIRONMENTS_EMPTY,
  RUNNING_ENVIRONMENTS_INTRO,
  RUNNING_ENVIRONMENTS_POLL_MS,
  RUNNING_ENVIRONMENTS_TITLE,
  environmentSweepView,
  qaSlotsLabel,
  runningEnvironmentView,
  stopAllQaConfirm,
  stopEnvironmentConfirm,
  stoppableQaCount,
  sweepCountLabel,
  type EnvironmentTone,
  type RunningEnvironmentWire,
  type RunningEnvironmentsWire,
} from '@shared/utils/runningEnvironments';
import { api } from '../utils/api';
import { buildNavigationHash } from '../utils/navigation';

const TONE_CLASS: Record<EnvironmentTone, string> = {
  ok: 'text-emerald-400 border-emerald-900/50 bg-emerald-950/30',
  busy: 'text-sky-300 border-sky-900/50 bg-sky-950/30',
  error: 'text-red-400 border-red-900/50 bg-red-950/30',
  idle: 'text-gray-400 border-gray-700 bg-gray-900/50',
};

interface Pending {
  title: string;
  message: string;
  action: string;
  run: () => Promise<unknown>;
}

/** Where the Finalize run or pull request opens, when the viewer can open it. */
function sourceHref(env: RunningEnvironmentWire): string | null {
  if (env.session) {
    const params = new URLSearchParams({ session: env.session.id, agent: env.session.agentId });
    if (env.runId) params.set('run', env.runId);
    return `#/chat?${params}`;
  }
  if (env.prNumber !== null && env.project.state === 'known') {
    return buildNavigationHash({
      view: 'pulls',
      projectId: env.project.id,
      prNumber: env.prNumber,
    });
  }
  return null;
}

/**
 * Settings, Hub admin: every QA and PR environment that exists, with Stop, and
 * what the leftover sweep removed lately. Polls while the page is visible.
 */
export default function RunningEnvironmentsSection() {
  const [data, setData] = useState<RunningEnvironmentsWire | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [busy, setBusy] = useState(false);
  // Only the answer to the newest request is shown.
  const latest = useRef(0);

  const load = useCallback(async () => {
    const seq = ++latest.current;
    try {
      const next = await api.getRunningEnvironments();
      if (seq !== latest.current) return;
      setData(next);
      setError(null);
    } catch (err: any) {
      if (seq === latest.current) setError(err?.message || 'Failed to load the environments');
    }
  }, []);

  useEffect(() => {
    void load();
    const refresh = () => {
      if (!document.hidden) void load();
    };
    const timer = setInterval(refresh, RUNNING_ENVIRONMENTS_POLL_MS);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      latest.current = -1;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [load]);

  const confirm = async () => {
    if (!pending) return;
    setBusy(true);
    let failed: string | null = null;
    try {
      await pending.run();
    } catch (err: any) {
      failed = err?.message || 'Failed to stop the environment';
    }
    setBusy(false);
    setPending(null);
    await load();
    if (failed) setError(failed);
  };

  const environments = data?.environments ?? [];
  const qaCount = stoppableQaCount(environments);

  return (
    <div className="space-y-8" data-testid="running-environments">
      <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-lg font-semibold flex items-center gap-2">
            <Boxes size={18} className="text-indigo-400" />
            {RUNNING_ENVIRONMENTS_TITLE}
          </h3>
          {qaCount > 0 && (
            <button
              type="button"
              onClick={() =>
                setPending({ ...stopAllQaConfirm(qaCount), run: () => api.stopAllQaEnvironments() })
              }
              className="flex items-center gap-1.5 text-xs px-3 py-1.5 rounded-lg border border-red-900/60 text-red-300 hover:bg-red-950/40"
              data-testid="stop-all-qa"
            >
              <Square size={12} />
              Stop all QA environments
            </button>
          )}
        </div>
        <p className="text-xs text-gray-500">{RUNNING_ENVIRONMENTS_INTRO}</p>
        {data && (
          <p className="text-xs text-gray-400">
            {data.organization} · {qaSlotsLabel(data.qaSlots)}
          </p>
        )}
        {error && (
          <p role="alert" className="text-sm text-red-400 flex items-center gap-1.5">
            <AlertCircle size={14} className="shrink-0" /> {error}
          </p>
        )}
        {!data && !error && (
          <p className="text-sm text-gray-500 flex items-center gap-2">
            <Loader2 size={14} className="animate-spin" /> Loading…
          </p>
        )}
        {data && environments.length === 0 && (
          <p className="text-sm text-gray-500 rounded-lg border border-gray-800 px-4 py-6 text-center">
            {RUNNING_ENVIRONMENTS_EMPTY}
          </p>
        )}
        {data && environments.length > 0 && (
          <ul className="space-y-2">
            {environments.map((env) => {
              const view = runningEnvironmentView(env, data.now);
              const href = sourceHref(env);
              return (
                <li
                  key={view.key}
                  className="rounded-lg border border-gray-800 bg-gray-900/50 px-3 py-2.5 flex flex-col sm:flex-row sm:items-start gap-2 sm:gap-3"
                  data-testid={`environment-${env.id}`}
                >
                  <div className="flex-1 min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-gray-800 text-gray-300">
                        {view.kindLabel}
                      </span>
                      <span className="text-sm text-gray-200 break-words min-w-0">
                        {view.project}
                      </span>
                      {view.source &&
                        (href ? (
                          <a href={href} className="text-sm text-blue-400 hover:underline">
                            {view.source}
                          </a>
                        ) : (
                          <span className="text-sm text-gray-400">{view.source}</span>
                        ))}
                      {env.commit && (
                        <span className="text-xs text-gray-500 font-mono">{env.commit}</span>
                      )}
                    </div>
                    <span
                      className={`inline-block text-xs px-1.5 py-0.5 rounded border ${TONE_CLASS[view.tone]}`}
                    >
                      {view.state}
                    </span>
                    {view.note && <p className="text-xs text-gray-400 break-words">{view.note}</p>}
                    <p className="text-xs text-gray-500 break-words">
                      {view.age} · {view.limit} · {view.where}
                    </p>
                  </div>
                  {env.canStop && (
                    <button
                      type="button"
                      onClick={() =>
                        setPending({
                          ...stopEnvironmentConfirm(env),
                          run: () => api.stopRunningEnvironment(env.kind, env.id),
                        })
                      }
                      className="self-start shrink-0 flex items-center gap-1 text-xs text-gray-300 hover:text-white px-2 py-1 rounded border border-gray-700"
                      data-testid={`environment-stop-${env.id}`}
                    >
                      {env.cleanup ? <RotateCcw size={12} /> : <Square size={12} />}
                      {view.stopLabel}
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {data && (
        <section className="space-y-3" data-testid="environment-sweep">
          <h4 className="text-sm font-semibold text-gray-200">{ENVIRONMENT_SWEEP_TITLE}</h4>
          <p className="text-xs text-gray-500">{ENVIRONMENT_SWEEP_INTRO}</p>
          <p className="text-sm text-gray-300">{sweepCountLabel(data.sweep)}</p>
          {data.sweep.entries.length === 0 ? (
            <p className="text-xs text-gray-500">{ENVIRONMENT_SWEEP_EMPTY}</p>
          ) : (
            <ul className="divide-y divide-gray-800 rounded-lg border border-gray-800">
              {data.sweep.entries.map((entry, i) => {
                const view = environmentSweepView(entry, data.now);
                return (
                  <li key={`${entry.at}-${i}`} className="px-3 py-2 space-y-1">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <span
                        className={`text-xs px-1.5 py-0.5 rounded border ${TONE_CLASS[view.tone]}`}
                      >
                        {view.outcome}
                      </span>
                      <span className="text-sm text-gray-200 break-words min-w-0">{view.what}</span>
                      <span className="text-xs text-gray-500">{view.when}</span>
                    </div>
                    <p className="text-xs text-gray-400 break-words">{view.reason}</p>
                    {view.error && <p className="text-xs text-red-400 break-words">{view.error}</p>}
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      )}

      {pending && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
          onKeyDown={(e) => {
            if (e.key === 'Escape' && !busy) setPending(null);
          }}
        >
          <div
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="stop-environment-title"
            aria-describedby="stop-environment-message"
            className="w-full max-w-md rounded-lg border border-gray-700 bg-gray-900 p-4 space-y-3 shadow-xl"
          >
            <h2 id="stop-environment-title" className="text-base font-semibold text-gray-100">
              {pending.title}
            </h2>
            <p id="stop-environment-message" className="text-sm text-gray-300">
              {pending.message}
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                autoFocus
                onClick={() => setPending(null)}
                disabled={busy}
                className="text-sm px-3 py-1.5 rounded-lg border border-gray-700 text-gray-300 hover:bg-gray-800 disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void confirm()}
                disabled={busy}
                className="text-sm px-3 py-1.5 rounded-lg bg-red-600 hover:bg-red-500 text-white disabled:opacity-50"
                data-testid="stop-environment-confirm"
              >
                {pending.action}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

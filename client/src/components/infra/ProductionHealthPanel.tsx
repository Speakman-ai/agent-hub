import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertCircle, Loader2, Server } from 'lucide-react';
import {
  PRODUCTION_HEALTH_COPY as COPY,
  PRODUCTION_HEALTH_POLL_MS,
  durationText,
  healthBars,
  uptimeText,
  usageRows,
  type HealthBar,
  type ProductionHealthWire,
} from '@shared/utils/productionHealth';
import { productionStateView } from '@shared/utils/productionEnvironment';
import { useVisibleIntervalRefresh } from '../../hooks/useVisibleIntervalRefresh';
import { api } from '../../utils/api';

function Figure({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div className="rounded-xl border border-gray-800 bg-gray-900/50 p-4">
      <dt className="text-xs text-gray-500">{label}</dt>
      <dd className="mt-1 text-lg font-semibold text-gray-100">{value}</dd>
      {note && <p className="mt-0.5 text-xs text-gray-500">{note}</p>}
    </div>
  );
}

const TRACKS = [
  { key: 'cpu', label: 'CPU' },
  { key: 'memory', label: 'Memory' },
] as const;

function Track({ bars, of, label }: { bars: HealthBar[]; of: 'cpu' | 'memory'; label: string }) {
  return (
    <div>
      <p className="mb-1 text-xs text-gray-400">{label}</p>
      <div className="flex h-16 items-end gap-px" role="img" aria-label={`${label}, ${COPY.chart}`}>
        {bars.map((b) => (
          <div
            key={b.at}
            title={`${new Date(b.at).toLocaleTimeString()}: ${
              b[of] === null ? 'not measured' : `${Math.round(b[of]!)}% of what is reserved`
            }${b.up ? '' : ', down'}`}
            className={`min-w-px flex-1 rounded-sm ${b.up ? 'bg-sky-500/70' : 'bg-red-500/70'}`}
            style={{ height: b.up ? `${Math.max(2, b[of] ?? 0)}%` : '100%' }}
          />
        ))}
      </div>
    </div>
  );
}

/**
 * The Infrastructure page of a self-running project: how its production app has been,
 * from Agent Hub's own hosts. There is no AWS account to set up here.
 */
export default function ProductionHealthPanel({
  projectId,
  projectName,
}: {
  projectId: string;
  projectName?: string;
}) {
  const [data, setData] = useState<ProductionHealthWire | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Only the answer to the newest request is shown.
  const latest = useRef(0);

  const load = useCallback(async () => {
    const seq = ++latest.current;
    try {
      const next = await api.getProductionHealth(projectId);
      if (seq !== latest.current) return;
      setData(next);
      setError(null);
    } catch (err: any) {
      if (seq === latest.current) setError(err?.message || COPY.loadFailed);
    }
  }, [projectId]);

  useEffect(() => {
    setData(null);
    void load();
  }, [load]);
  useVisibleIntervalRefresh(load, PRODUCTION_HEALTH_POLL_MS);

  const bars = data ? healthBars(data) : [];
  const view = data?.state
    ? productionStateView({ state: data.state, stopping: data.stopping })
    : null;
  return (
    <div className="flex h-full flex-col overflow-y-auto" data-testid="production-health">
      <header className="mb-4 flex items-center gap-2">
        <Server size={18} className="text-gray-400" />
        <div>
          <h2 className="text-lg font-semibold text-gray-100">Infrastructure</h2>
          <p className="text-xs text-gray-500">
            {COPY.intro}
            {projectName ? ` Project: ${projectName}.` : ''}
          </p>
        </div>
      </header>
      {error && (
        <p className="mb-3 flex items-center gap-2 text-sm text-red-300" role="alert">
          <AlertCircle size={14} /> {error}
        </p>
      )}
      {!data && !error && <Loader2 size={16} className="animate-spin text-gray-500" />}
      {data && !view && (
        <p className="text-sm text-gray-400" data-testid="production-health-empty">
          {COPY.empty}
        </p>
      )}
      {data && view && (
        <div className="space-y-4">
          <dl className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Figure
              label="State"
              value={view.label}
              note={
                data.liveSince !== null
                  ? `Up for ${durationText(Date.now() - data.liveSince)}`
                  : (data.detail ?? undefined)
              }
            />
            <Figure label="Uptime, 24 hours" value={uptimeText(data.day.uptime)} />
            <Figure label="Uptime, 7 days" value={uptimeText(data.week.uptime)} />
            <Figure
              label="Restarts, 24 hours"
              value={String(data.day.restarts)}
              note={`${data.week.restarts} in 7 days`}
            />
          </dl>
          <section className="rounded-xl border border-gray-800 bg-gray-900/50 p-4">
            <h3 className="text-sm font-medium text-gray-200">
              Use of what is reserved{data.size ? ` (${data.size.name})` : ''}
            </h3>
            {!data.now && <p className="mt-1 text-xs text-amber-300">{COPY.waiting}</p>}
            <ul className="mt-3 space-y-3">
              {usageRows(data).map((row) => (
                <li key={row.key} data-testid={`production-usage-${row.key}`}>
                  <div className="flex justify-between text-xs">
                    <span className="text-gray-400">{row.label}</span>
                    <span className="text-gray-200">{row.text}</span>
                  </div>
                  <div className="mt-1 h-1.5 rounded-full bg-gray-800">
                    <div
                      className={`h-full rounded-full ${
                        (row.percent ?? 0) >= 90 ? 'bg-amber-500' : 'bg-sky-500'
                      }`}
                      style={{ width: `${row.percent ?? 0}%` }}
                    />
                  </div>
                </li>
              ))}
            </ul>
          </section>
          {bars.length > 0 && (
            <section className="rounded-xl border border-gray-800 bg-gray-900/50 p-4">
              <h3 className="text-sm font-medium text-gray-200">{COPY.chart}</h3>
              <p className="mb-3 text-xs text-gray-500">Red marks time the app was down.</p>
              <div className="space-y-4">
                {TRACKS.map((t) => (
                  <Track key={t.key} bars={bars} of={t.key} label={t.label} />
                ))}
              </div>
            </section>
          )}
        </div>
      )}
    </div>
  );
}

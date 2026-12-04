import { useCallback, useEffect, useState } from 'react';
import {
  AI_PROVIDER_LABELS,
  type AiProviderId,
  type AiUsageSummary,
  type AiUsageTotals,
} from '@shared/utils/aiProviders';
import type { AiProvidersBridge } from '../utils/aiProvidersBridge';

const buttonClass =
  'rounded-md border border-gray-700 px-2 py-1 text-xs text-gray-200 hover:bg-gray-800 disabled:opacity-50';

function formatTotals(t: AiUsageTotals): string {
  const n = (v: number) => v.toLocaleString();
  const requests = `${n(t.requests)} ${t.requests === 1 ? 'request' : 'requests'}`;
  return `${requests}, ${n(t.inputTokens)} in / ${n(t.outputTokens)} out tokens`;
}

/** Requests and tokens per provider, counted on this computer by the model gateway. */
export default function AiUsagePanel({
  bridge,
  providerNames = {},
}: {
  bridge: AiProvidersBridge;
  providerNames?: Partial<Record<AiProviderId, string>>;
}) {
  const [usage, setUsage] = useState<AiUsageSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const res = await bridge.usage();
    if (res.ok) {
      setUsage(res.usage);
      setError(null);
    } else setError(res.error);
  }, [bridge]);

  useEffect(() => {
    void load();
  }, [load]);

  async function reset(provider?: AiProviderId) {
    const label = provider ? (providerNames[provider] ?? AI_PROVIDER_LABELS[provider]) : null;
    const question = label
      ? `Reset the usage counts for ${label}?`
      : 'Reset the usage counts for every provider?';
    if (!window.confirm(question)) return;
    setBusy(true);
    try {
      const res = await bridge.resetUsage(provider);
      if (res.ok) setUsage(res.usage);
      else setError(res.error);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-2 rounded-lg border border-gray-800 p-3" data-testid="ai-usage">
      <div className="flex items-center justify-between gap-2">
        <h4 className="text-sm font-semibold text-gray-200">Usage</h4>
        <div className="flex gap-2">
          <button type="button" className={buttonClass} onClick={() => void load()}>
            Refresh
          </button>
          {usage && usage.providers.length > 0 && (
            <button
              type="button"
              className={buttonClass}
              disabled={busy}
              data-testid="ai-usage-reset-all"
              onClick={() => void reset()}
            >
              Reset all
            </button>
          )}
        </div>
      </div>
      <p className="text-xs text-gray-500">
        Counted on this computer from what each provider reports. Check the provider&apos;s
        dashboard for billing.
      </p>
      {error && (
        <p role="alert" className="text-xs text-red-300">
          {error}
        </p>
      )}
      {usage && usage.providers.length === 0 && (
        <p className="text-xs text-gray-400" data-testid="ai-usage-empty">
          No requests in the last 30 days.
        </p>
      )}
      {usage && usage.providers.length > 0 && (
        <table className="w-full text-left text-xs text-gray-300">
          <thead className="text-gray-500">
            <tr>
              <th className="py-1 font-normal">Provider</th>
              <th className="py-1 font-normal">Today</th>
              <th className="py-1 font-normal">Last 30 days</th>
              <th className="py-1 font-normal">Errors (30 days)</th>
              <th className="py-1" />
            </tr>
          </thead>
          <tbody>
            {usage.providers.map((p) => (
              <tr
                key={p.provider}
                className="border-t border-gray-800 align-top"
                data-testid={`ai-usage-${p.provider}`}
              >
                <td className="py-1 pr-2">
                  {providerNames[p.provider] ?? AI_PROVIDER_LABELS[p.provider]}
                  <span className="block text-gray-500">
                    {p.breakdown
                      .map((b) => b.model)
                      .filter((m, i, all) => all.indexOf(m) === i)
                      .join(', ')}
                  </span>
                </td>
                <td className="py-1 pr-2">{formatTotals(p.today)}</td>
                <td className="py-1 pr-2">{formatTotals(p.last30Days)}</td>
                <td className="py-1 pr-2">{p.last30Days.errors.toLocaleString()}</td>
                <td className="py-1 text-right">
                  <button
                    type="button"
                    className={buttonClass}
                    disabled={busy}
                    data-testid={`ai-usage-reset-${p.provider}`}
                    onClick={() => void reset(p.provider)}
                  >
                    Reset
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

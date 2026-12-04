/**
 * Local request and token counters for the model gateway, shown in
 * Settings > AI providers. One file under the data dir:
 *
 *   ai-usage.json  { version, days: { "YYYY-MM-DD": { "<provider>|<purpose>|<model>": totals } } }
 *
 * Days are local dates. Only counts are kept, never prompt or answer text.
 * Counts are held in memory and written a moment after the last change (and
 * on flush), so a burst of completions is one write. Days older than
 * RETENTION_DAYS are dropped on every write.
 */
import path from 'node:path';
import {
  AI_PROVIDER_IDS,
  AI_PURPOSES,
  isAiProviderId,
  isAiPurpose,
  type AiProviderId,
  type AiProviderUsage,
  type AiPurpose,
  type AiUsageSummary,
  type AiUsageTotals,
} from '../shared/utils/aiProviders.js';
import { readJson, writeAtomic } from './key-cipher.js';

export const USAGE_RETENTION_DAYS = 90;
const SUMMARY_DAYS = 30;
const WRITE_DELAY_MS = 2_000;

interface UsageFile {
  version: 1;
  days: Record<string, Record<string, AiUsageTotals>>;
}

export interface UsageRecord {
  provider: AiProviderId;
  purpose: AiPurpose;
  model: string;
  inputTokens?: number | null;
  outputTokens?: number | null;
  cachedInputTokens?: number | null;
  error?: boolean;
}

function zero(): AiUsageTotals {
  return { requests: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, errors: 0 };
}

function add(into: AiUsageTotals, from: AiUsageTotals): void {
  into.requests += from.requests;
  into.inputTokens += from.inputTokens;
  into.outputTokens += from.outputTokens;
  into.cachedInputTokens += from.cachedInputTokens;
  into.errors += from.errors;
}

function count(n: unknown): number {
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

/** Local calendar date, YYYY-MM-DD. */
export function localDay(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function dayOffset(d: Date, days: number): string {
  const shifted = new Date(d.getFullYear(), d.getMonth(), d.getDate() - days, 12);
  return localDay(shifted);
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

function cleanFile(raw: unknown): UsageFile {
  const out: UsageFile = { version: 1, days: {} };
  const days = (raw as Partial<UsageFile> | null)?.days;
  if (!days || typeof days !== 'object') return out;
  for (const [day, buckets] of Object.entries(days)) {
    if (!DAY_RE.test(day) || !buckets || typeof buckets !== 'object') continue;
    const clean: Record<string, AiUsageTotals> = {};
    for (const [key, t] of Object.entries(buckets)) {
      const [provider, purpose] = key.split('|');
      if (!isAiProviderId(provider) || !isAiPurpose(purpose)) continue;
      const totals = (t ?? {}) as Partial<AiUsageTotals>;
      clean[key] = {
        requests: count(totals.requests),
        inputTokens: count(totals.inputTokens),
        outputTokens: count(totals.outputTokens),
        cachedInputTokens: count(totals.cachedInputTokens),
        errors: count(totals.errors),
      };
    }
    out.days[day] = clean;
  }
  return out;
}

export function createAiUsageStore(
  dir: string,
  opts: {
    now?: () => Date;
    write?: (file: string, contents: string) => void;
    writeDelayMs?: number;
  } = {},
) {
  const now = opts.now ?? (() => new Date());
  const write = opts.write ?? writeAtomic;
  const writeDelayMs = opts.writeDelayMs ?? WRITE_DELAY_MS;
  const file = path.join(dir, 'ai-usage.json');
  let data: UsageFile | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  function load(): UsageFile {
    data ??= cleanFile(readJson<unknown>(file, null));
    return data;
  }

  function prune(d: UsageFile): void {
    const oldest = dayOffset(now(), USAGE_RETENTION_DAYS - 1);
    for (const day of Object.keys(d.days)) if (day < oldest) delete d.days[day];
  }

  function flush(): void {
    if (timer) clearTimeout(timer);
    timer = null;
    if (!data) return;
    prune(data);
    try {
      write(file, JSON.stringify(data) + '\n');
    } catch {
      // Counters are best effort; the next change tries again.
    }
  }

  function schedule(): void {
    if (timer) return;
    timer = setTimeout(flush, writeDelayMs);
    timer.unref?.();
  }

  /** Count one finished provider request (whatever its outcome). */
  function record(r: UsageRecord): void {
    const d = load();
    const day = localDay(now());
    const key = `${r.provider}|${r.purpose}|${r.model}`;
    const buckets = (d.days[day] ??= {});
    const t = (buckets[key] ??= zero());
    t.requests += 1;
    t.inputTokens += count(r.inputTokens);
    t.outputTokens += count(r.outputTokens);
    t.cachedInputTokens += count(r.cachedInputTokens);
    if (r.error) t.errors += 1;
    schedule();
  }

  function summary(): AiUsageSummary {
    const d = load();
    const today = localDay(now());
    const from = dayOffset(now(), SUMMARY_DAYS - 1);
    const byProvider = new Map<AiProviderId, AiProviderUsage>();
    const rows = new Map<string, AiProviderUsage['breakdown'][number]>();
    for (const [day, buckets] of Object.entries(d.days)) {
      if (day < from || day > today) continue;
      for (const [key, totals] of Object.entries(buckets)) {
        const [provider, purpose, ...rest] = key.split('|') as [AiProviderId, AiPurpose, string];
        const model = rest.join('|');
        let p = byProvider.get(provider);
        if (!p) {
          p = { provider, today: zero(), last30Days: zero(), breakdown: [] };
          byProvider.set(provider, p);
        }
        let row = rows.get(key);
        if (!row) {
          row = { model, purpose, today: zero(), last30Days: zero() };
          rows.set(key, row);
          p.breakdown.push(row);
        }
        add(p.last30Days, totals);
        add(row.last30Days, totals);
        if (day === today) {
          add(p.today, totals);
          add(row.today, totals);
        }
      }
    }
    const providers = AI_PROVIDER_IDS.flatMap((id) => {
      const p = byProvider.get(id);
      if (!p) return [];
      p.breakdown.sort(
        (a, b) =>
          b.last30Days.requests - a.last30Days.requests ||
          AI_PURPOSES.indexOf(a.purpose) - AI_PURPOSES.indexOf(b.purpose) ||
          a.model.localeCompare(b.model),
      );
      return [p];
    });
    return { today, providers };
  }

  /** Clear the counters for one provider, or all of them. */
  function reset(provider?: AiProviderId): void {
    const d = load();
    for (const buckets of Object.values(d.days)) {
      for (const key of Object.keys(buckets)) {
        if (!provider || key.startsWith(`${provider}|`)) delete buckets[key];
      }
    }
    for (const [day, buckets] of Object.entries(d.days)) {
      if (Object.keys(buckets).length === 0) delete d.days[day];
    }
    flush();
  }

  return { record, summary, reset, flush, file };
}

export type AiUsageStore = ReturnType<typeof createAiUsageStore>;

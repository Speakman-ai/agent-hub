import type { ProjectRuleSource } from './projectRules.js';

/** Category keys returned by GET /api/sessions/:id/context-usage. */
export type ContextUsageCategoryKey =
  | 'system'
  | 'rules'
  | 'skills'
  | 'wiki'
  | 'memory'
  | 'engine'
  | 'conversation';

/** GET /api/sessions/:id/context-usage */
export interface SessionContextUsage {
  sessionId: string;
  engine: string | null;
  model: string | null;
  source: 'reported' | 'estimated' | 'none';
  totalTokens: number;
  contextWindow: number | null;
  percent: number | null;
  categories: Array<{ key: ContextUsageCategoryKey; label: string; tokens: number }>;
  updatedAt: string | null;
  /** Rules behind the latest turn; null when the turn did not resolve rules. */
  rules?: ContextRulesReport | null;
}

/**
 * Why a rule's text reached the turn: `always` (alwaysApply), `glob` (a glob
 * matched `file`), `manual` (named with `@`), `listed` (inlined because the
 * turn cannot load rules on demand), `requested` (loaded by the agent with
 * the `rule` action).
 */
export type ContextRuleReason = 'always' | 'glob' | 'manual' | 'listed' | 'requested';

export interface ContextRuleLoaded {
  name: string;
  source: ProjectRuleSource;
  /** Repo-relative file; '' for a personal rule. */
  path: string;
  reason: ContextRuleReason;
  /** The file a glob matched, for `glob`. */
  file: string | null;
  /** UTF-8 bytes of rule text the turn carried. */
  bytes: number;
}

export interface ContextRuleIndexed {
  name: string;
  source: ProjectRuleSource;
  mode: 'auto' | 'agent';
  globs: string[];
}

export interface ContextRulesReport {
  /** UTF-8 bytes of always-on rules inlined this turn. */
  alwaysBytes: number;
  /** Budget warnings, e.g. always-on rules over 12 KB. */
  warnings: string[];
  loaded: ContextRuleLoaded[];
  /** Rules listed in the index only, not loaded. */
  indexed: ContextRuleIndexed[];
  /** Rules left out because the engine reads them from the checkout itself. */
  nativeSkipped: string[];
}

const RULE_SOURCE_LABELS: Record<ProjectRuleSource, string> = {
  'agent-hub': '.agent-hub/rules',
  cursor: '.cursor/rules',
  claude: '.claude/rules',
  'claude-md': 'CLAUDE.md',
  'agents-md': 'AGENTS.md',
  personal: 'Personal',
};

export function ruleSourceLabel(source: ProjectRuleSource): string {
  return RULE_SOURCE_LABELS[source] ?? source;
}

/** Plain-language reason a rule was loaded, e.g. "Matched client/src/App.tsx". */
export function ruleReasonLabel(rule: Pick<ContextRuleLoaded, 'reason' | 'file'>): string {
  switch (rule.reason) {
    case 'always':
      return 'Always applies';
    case 'glob':
      return rule.file ? `Matched ${rule.file}` : 'Matched a changed file';
    case 'manual':
      return 'Requested with @';
    case 'listed':
      return 'Inlined, cannot load on demand here';
    case 'requested':
      return 'Requested by agent';
    default:
      return String(rule.reason);
  }
}

/** 900 → "900 B", 12800 → "12.5 KB". */
export function formatRuleBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '0 B';
  if (n < 1024) return `${Math.round(n)} B`;
  return `${Math.round((n / 1024) * 10) / 10} KB`;
}

/** Swatch colors per category, shared by the bar and the legend. */
export const CONTEXT_CATEGORY_COLORS: Record<ContextUsageCategoryKey, string> = {
  system: '#cbd5e1',
  rules: '#86efac',
  skills: '#fcd34d',
  wiki: '#67e8f9',
  memory: '#c084fc',
  engine: '#818cf8',
  conversation: '#ea580c',
};

/** 1700 → "1.7K", 256000 → "256K", 1000000 → "1M". */
export function formatTokenCount(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '0';
  if (n < 1000) return String(Math.round(n));
  const [div, unit] = n >= 1_000_000 ? [1_000_000, 'M'] : [1000, 'K'];
  const v = n / div;
  const rounded = v >= 100 ? Math.round(v) : Math.round(v * 10) / 10;
  return `${rounded}${unit}`;
}

/** Bar segment widths as percentages of the context window (or of the total when unknown). */
export function contextBarSegments(
  categories: Array<{ key: ContextUsageCategoryKey; tokens: number }>,
  contextWindow: number | null,
): Array<{ key: ContextUsageCategoryKey; widthPct: number }> {
  const total = categories.reduce((a, c) => a + c.tokens, 0);
  const denom = Math.max(contextWindow ?? 0, total);
  if (denom <= 0) return [];
  return categories
    .filter((c) => c.tokens > 0)
    .map((c) => ({ key: c.key, widthPct: (c.tokens / denom) * 100 }));
}

/**
 * Poll `fetchUsage` every `intervalMs` until the returned stop function runs.
 * Only the newest response is applied: one that resolves after a later
 * request already landed is dropped, and nothing applies after stop. Callers
 * start a fresh poller per session, so a slow response for the previous
 * session can't overwrite the current one.
 */
export function startLatestOnlyPolling<T>(opts: {
  fetchUsage: () => Promise<T>;
  onData: (data: T) => void;
  onError: (err: unknown) => void;
  intervalMs: number;
}): () => void {
  let stopped = false;
  let issued = 0;
  let applied = 0;
  const tick = () => {
    const seq = ++issued;
    opts.fetchUsage().then(
      (data) => {
        if (stopped || seq < applied) return;
        applied = seq;
        opts.onData(data);
      },
      (err: unknown) => {
        if (stopped || seq < applied) return;
        opts.onError(err);
      },
    );
  };
  tick();
  const timer = setInterval(tick, opts.intervalMs);
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

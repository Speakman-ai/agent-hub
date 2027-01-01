import {
  securityTabs,
  SEVERITY_ORDER,
  totalCount,
  type SecurityTab,
  type SeverityCounts,
} from '../../utils/securityScanner';

const DOT_CLASS: Record<string, string> = {
  critical: 'bg-red-500/25 text-red-300',
  high: 'bg-orange-500/25 text-orange-300',
  medium: 'bg-amber-500/25 text-amber-300',
  low: 'bg-gray-600/40 text-gray-300',
  unknown: 'bg-gray-700/40 text-gray-400',
};

/** Category tabs, each with its open findings counted by severity. */
export default function SecurityCategoryTabs({
  active,
  counts,
  runs,
  onChange,
}: {
  active: SecurityTab;
  counts: Record<SecurityTab, SeverityCounts>;
  /** The /runs answer, which says whether the project has a Live site tab. */
  runs?: unknown;
  onChange: (tab: SecurityTab) => void;
}) {
  return (
    <div
      role="tablist"
      aria-label="Finding categories"
      className="flex items-center gap-1 px-4 py-2 border-b border-gray-800 bg-gray-900/40 overflow-x-auto"
    >
      {securityTabs(runs).map((t) => {
        const c = counts[t.key];
        const nonZero = SEVERITY_ORDER.filter((s) => (c?.[s] ?? 0) > 0);
        const selected = active === t.key;
        return (
          <button
            key={t.key}
            type="button"
            role="tab"
            aria-selected={selected}
            onClick={() => onChange(t.key)}
            data-testid={`security-tab-${t.key}`}
            title={
              totalCount(c) > 0
                ? `${totalCount(c)} open: ${nonZero.map((s) => `${c[s]} ${s}`).join(', ')}`
                : 'No open findings'
            }
            className={`inline-flex items-center gap-1.5 text-xs px-2.5 py-1 rounded whitespace-nowrap transition-colors ${
              selected
                ? 'bg-gray-700 text-gray-100'
                : 'text-gray-400 hover:text-gray-200 hover:bg-gray-800'
            }`}
          >
            {t.label}
            <span
              className="inline-flex items-center gap-0.5"
              data-testid={`security-tab-counts-${t.key}`}
            >
              {nonZero.length === 0 ? (
                <span className="text-[10px] px-1 rounded-full bg-gray-800 text-gray-500">0</span>
              ) : (
                nonZero.map((s) => (
                  <span
                    key={s}
                    data-testid={`security-tab-count-${t.key}-${s}`}
                    className={`text-[10px] font-semibold px-1 rounded-full min-w-[1rem] text-center ${DOT_CLASS[s]}`}
                  >
                    {c[s]}
                  </span>
                ))
              )}
            </span>
          </button>
        );
      })}
    </div>
  );
}

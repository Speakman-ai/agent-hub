import { useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleSlash,
  Clock,
  Loader2,
  XCircle,
} from 'lucide-react';
import {
  categoryRunState,
  runStatusText,
  SECURITY_CATEGORIES,
  tabLabel,
  type CategoryRunState,
  type SecurityCategory,
} from '../../utils/securityScanner';
import { relativeTime } from './securityUi';

function StatusIcon({ state }: { state: CategoryRunState }) {
  switch (state.status) {
    case 'running':
      return <Loader2 size={12} className="animate-spin text-blue-300" />;
    case 'succeeded':
      return <CheckCircle2 size={12} className="text-emerald-400" />;
    case 'partial':
      return <AlertTriangle size={12} className="text-amber-400" />;
    case 'failed':
      return <XCircle size={12} className="text-red-400" />;
    case 'unavailable':
      return <CircleSlash size={12} className="text-gray-500" />;
    default:
      return <Clock size={12} className="text-gray-500" />;
  }
}

function NotEvaluated({ items }: { items: CategoryRunState['notEvaluated'] }) {
  const [open, setOpen] = useState(false);
  if (items.length === 0) return null;
  return (
    <div data-testid="security-not-evaluated">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        data-testid="security-not-evaluated-toggle"
        className="inline-flex items-center gap-1 text-[11px] text-amber-300 hover:text-amber-200"
      >
        {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        {items.length} check{items.length === 1 ? '' : 's'} not evaluated
      </button>
      {open ? (
        <ul className="mt-1 ml-4 space-y-0.5 text-[11px]">
          {items.map((n, i) => (
            <li key={`${n.ruleId}-${i}`} className="text-gray-400 break-words">
              <span className="font-mono text-gray-300">{n.ruleId}</span>: {n.reason}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/**
 * Run state of one category: last run, status, tool version, failures,
 * checks that were not evaluated, and whether automatic scans include it.
 */
export function CategoryRunHeader({
  runs,
  category,
  canToggle,
  savingToggle,
  onToggleEnabled,
}: {
  runs: any;
  category: SecurityCategory;
  canToggle: boolean;
  savingToggle: boolean;
  onToggleEnabled: (category: SecurityCategory, enabled: boolean) => void;
}) {
  const state = categoryRunState(runs, category);
  return (
    <div
      data-testid={`security-run-${category}`}
      data-status={state.status}
      className="px-4 py-2 border-b border-gray-800 bg-gray-900/20 space-y-1"
    >
      <div className="flex items-center gap-3 flex-wrap text-[11px]">
        <span className="inline-flex items-center gap-1.5 text-gray-300">
          <StatusIcon state={state} />
          <span data-testid="security-run-status">{runStatusText(state)}</span>
        </span>
        {state.lastRunAt ? (
          <span className="text-gray-500" data-testid="security-run-last">
            Last run {relativeTime(state.lastRunAt)}
          </span>
        ) : null}
        {state.toolVersions.length > 0 ? (
          <span className="text-gray-500 font-mono" data-testid="security-run-tool">
            {state.toolVersions.join(', ')}
          </span>
        ) : null}
        {canToggle ? (
          <label
            className="ml-auto inline-flex items-center gap-1 text-gray-400 cursor-pointer"
            title="Whether scheduled and on-push scans include this category"
          >
            <input
              type="checkbox"
              checked={state.enabled}
              disabled={savingToggle}
              onChange={() => onToggleEnabled(category, !state.enabled)}
              data-testid={`security-category-enabled-${category}`}
              className="accent-emerald-500"
            />
            Include in automatic scans
          </label>
        ) : null}
      </div>
      {state.status === 'unavailable' && state.unavailableReason ? (
        <p className="text-[11px] text-gray-500" data-testid="security-run-unavailable">
          {state.unavailableReason}. Findings already recorded stay as they are.
        </p>
      ) : null}
      {state.status === 'partial' || (state.status === 'failed' && state.errors.length > 1) ? (
        <ul className="text-[11px] text-red-300 space-y-0.5" data-testid="security-run-errors">
          {state.errors.map((e, i) => (
            <li key={i} className="break-words">
              {e}
            </li>
          ))}
        </ul>
      ) : null}
      <NotEvaluated items={state.notEvaluated} />
    </div>
  );
}

/** All tab: one line per category so a failed or missing scanner is visible at a glance. */
export function AllCategoriesRunSummary({
  runs,
  onSelect,
}: {
  runs: any;
  onSelect: (category: SecurityCategory) => void;
}) {
  return (
    <div
      data-testid="security-run-summary"
      className="px-4 py-2 border-b border-gray-800 bg-gray-900/20 flex items-center gap-x-4 gap-y-1 flex-wrap text-[11px]"
    >
      {SECURITY_CATEGORIES.map((c) => {
        const state = categoryRunState(runs, c);
        return (
          <button
            key={c}
            type="button"
            onClick={() => onSelect(c)}
            data-testid={`security-run-summary-${c}`}
            data-status={state.status}
            title={runStatusText(state)}
            className={`inline-flex items-center gap-1.5 hover:text-gray-200 ${
              state.enabled ? 'text-gray-400' : 'text-gray-600'
            }`}
          >
            <StatusIcon state={state} />
            <span className="text-gray-300">{tabLabel(c)}</span>
            <span>
              {state.status === 'running'
                ? 'scanning'
                : state.status === 'unavailable'
                  ? 'unavailable'
                  : state.status === 'failed' || state.status === 'partial'
                    ? 'failed'
                    : state.lastRunAt
                      ? relativeTime(state.lastRunAt)
                      : 'not scanned'}
            </span>
            {!state.enabled ? <span>(off)</span> : null}
          </button>
        );
      })}
    </div>
  );
}

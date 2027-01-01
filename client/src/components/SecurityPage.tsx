import { workbenchOverlay } from './codeview/workbenchOverlay';
import { useState, useEffect, useCallback, useRef } from 'react';
import {
  ShieldAlert,
  ShieldCheck,
  AlertCircle,
  RefreshCw,
  Wrench,
  ChevronDown,
  CalendarClock,
  Radar,
} from 'lucide-react';
import { api } from '../utils/api';
import {
  buildSecurityAiTriagePatch,
  buildSecurityCategoryPatch,
  readSecurityAiTriage,
  buildSecurityScanPatch,
  nextScheduleConfig,
  readSecurityScheduleConfig,
  SECURITY_SCHEDULE_OPTIONS,
  type SecurityScheduleConfig,
} from '../utils/securitySchedule';
import {
  buildSecurityAutofixCategoryPatch,
  buildSecurityAutofixPatch,
  isSecurityAutofixCategory,
  nextAutofixConfig,
  readSecurityAutofixCategory,
  readSecurityAutofixConfig,
  securityAutofixMode,
  SECURITY_AUTOFIX_OPTIONS,
  type SecurityAutofixConfig,
} from '@shared/utils/securityAutofix';
import {
  autofixControl,
  autofixStartedMessage,
  filterFindingsByTab,
  findingCategory,
  fixAllMessage,
  fixCategoriesForTab,
  hasAutofixSettings,
  openCountsByTab,
  scanInProgress,
  scanNowControl,
  SECURITY_EMPTY_HINT,
  SELF_RUNNING_SCAN_NOTE,
  tabLabel,
  tabShowsAiTriage,
  tabShowsDependencyRescan,
  tabShowsFixActions,
  withCategoryEnabled,
  type SecurityCategory,
  type SecurityTab,
} from '../utils/securityScanner';
import DependencyFindingCard from './security/DependencyFindingCard';
import ScanFindingCard from './security/ScanFindingCard';
import SecurityCategoryTabs from './security/SecurityCategoryTabs';
import { AllCategoriesRunSummary, CategoryRunHeader } from './security/SecurityRunPanel';
import { AiTriageToggle, AutofixTabToggle, ConnectAwsEmptyState } from './security/SecurityExtras';
import { SecretsAllowlistPanel } from './security/SecretsAllowlistPanel';

// Severity → sort rank (most urgent first). Mirrors the server's ORDER BY so a
// re-fetch lands rows in the right place.
export const SEVERITY_RANK = { critical: 0, high: 1, medium: 2, low: 3, unknown: 4 } as Record<
  string,
  any
>;

// Server lifecycle statuses, mapped to the single-value `status` query the
// findings endpoint accepts (omit for "All").
const STATUS_FILTERS = [
  { key: 'open', label: 'Open', status: 'open' },
  { key: 'fixed', label: 'Fixed', status: 'fixed' },
  { key: 'dismissed', label: 'Dismissed', status: 'dismissed' },
  { key: 'all', label: 'All', status: undefined },
];

const SEVERITY_FILTERS = [
  { key: 'all', label: 'All severities' },
  { key: 'critical', label: 'Critical' },
  { key: 'high', label: 'High' },
  { key: 'medium', label: 'Medium' },
  { key: 'low', label: 'Low' },
];

// "Fix all" menu options. `minSeverity` is a threshold the server applies to the
// batch fix (null = every fixable finding). High includes critical, etc., so a
// fix never strands a more-urgent advisory than the one you picked.
const FIX_ALL_OPTIONS = [
  { key: 'critical', label: 'Critical only', minSeverity: 'critical' },
  { key: 'high', label: 'Critical & High', minSeverity: 'high' },
  { key: 'medium', label: 'Medium & up', minSeverity: 'medium' },
  { key: 'all', label: 'All severities', minSeverity: null },
] as Array<{ key: string; label: string; minSeverity: string | null }>;

// Sort findings most-urgent first, then most-recently-seen within a severity.
export function sortFindings(list: any) {
  return [...list].sort((a: any, b: any) => {
    const sa = SEVERITY_RANK[a.severity] ?? 5;
    const sb = SEVERITY_RANK[b.severity] ?? 5;
    if (sa !== sb) return sa - sb;
    return (b.last_seen_at || 0) - (a.last_seen_at || 0);
  });
}

// Total of the open critical + high counts — the number surfaced on the
// sidebar badge (the highest-signal "needs attention now" tally).
export function openCriticalHigh(openCounts: any) {
  if (!openCounts) return 0;
  return (openCounts.critical || 0) + (openCounts.high || 0);
}

// Tally findings into per-severity buckets plus an `all` total. Counts the
// currently-loaded list, so it tracks the active status filter (Open / Fixed /
// Dismissed / All) rather than the always-open server `openCounts`. Severities
// the buckets don't recognise fall into `unknown`.
export function countBySeverity(list: any) {
  const counts = { critical: 0, high: 0, medium: 0, low: 0, unknown: 0, all: 0 } as Record<
    string,
    any
  >;
  if (!Array.isArray(list)) return counts;
  for (const f of list) {
    counts.all += 1;
    if (counts[f?.severity] === undefined) counts.unknown += 1;
    else counts[f.severity] += 1;
  }
  return counts;
}

const EMPTY_COUNTS = { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 } as Record<string, any>;

// "Fix all ▾" split control: dispatches a session per category of the open tab
// to resolve its open findings, scoped to a chosen severity threshold. Distinct
// from Autofix, which rescans first; this acts on the CURRENT findings. The menu
// closes on pick or outside click; `busy` disables it while a fix is in flight,
// `disabled` while any scan/fix is running.
function FixAllMenu({ disabled, busy, hint, onPick }: any) {
  const [open, setOpen] = useState(false);
  const ref = useRef<any>(null);

  useEffect(() => {
    if (!open) return;
    const onDocClick = (e: any) => {
      if (ref.current && !ref.current.contains(e.target)) setOpen(false);
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, [open]);

  return (
    <div className="relative" ref={ref}>
      <button
        onClick={() => setOpen((v) => !v)}
        disabled={disabled}
        data-testid="security-fixall"
        title={hint}
        className="flex items-center gap-1 text-[11px] px-2 py-1 rounded text-emerald-300 hover:bg-emerald-500/10 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
      >
        <Wrench size={12} className={busy ? 'animate-pulse' : ''} />
        {busy ? 'Fixing…' : 'Fix all'}
        <ChevronDown size={12} />
      </button>
      {open ? (
        <div
          {...workbenchOverlay}
          data-testid="security-fixall-menu"
          className="absolute right-0 mt-1 z-10 min-w-[10rem] rounded-md border border-gray-700 bg-gray-900 shadow-lg py-1"
        >
          {FIX_ALL_OPTIONS.map((opt: any) => (
            <button
              key={opt.key}
              onClick={() => {
                setOpen(false);
                onPick(opt.minSeverity);
              }}
              data-testid={`security-fixall-${opt.key}`}
              className="block w-full text-left text-[11px] px-3 py-1.5 text-gray-300 hover:bg-gray-800 hover:text-gray-100 transition-colors"
            >
              {opt.label}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

// Automatic-scan schedule control: reads the project's persisted `securityScan`
// config (cadence + on-push) and writes changes through PATCH /api/projects/:id.
// Only meaningful for Hub-hosted (`agenthub`) projects — the scheduled scanner
// only runs for those — so it renders nothing for GitHub-hosted projects.
// Persisting requires Admin/Owner; a 403 (or any failure) surfaces as a toast
// and the optimistic change reverts.
function ScheduleControl({ projectId, onNotify }: any) {
  const [config, setConfig] = useState<SecurityScheduleConfig | null>(null);
  const [autofix, setAutofix] = useState<SecurityAutofixConfig | null>(null);
  const [hosted, setHosted] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const project: any = await api.getProject(projectId);
        if (cancelled) return;
        setHosted(project?.gitHost === 'agenthub');
        setConfig(readSecurityScheduleConfig(project));
        setAutofix(hasAutofixSettings(project) ? readSecurityAutofixConfig(project) : null);
      } catch {
        // Non-fatal: leave the control hidden if the project can't be read.
        if (!cancelled) setConfig(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  const persist = async (next: SecurityScheduleConfig) => {
    if (saving) return;
    const prev = config;
    setConfig(next); // optimistic
    setSaving(true);
    try {
      // Send the FULL intended state, not just the changed key — defensive
      // against the route replacing `securityScan` wholesale (it merges today).
      const updated: any = await api.updateProject(projectId, {
        securityScan: buildSecurityScanPatch(next),
      });
      setConfig(readSecurityScheduleConfig(updated));
    } catch (err: any) {
      setConfig(prev); // revert on failure (e.g. 403 not an Admin)
      onNotify?.(err?.message || 'Failed to update scan schedule', 'error');
    } finally {
      setSaving(false);
    }
  };

  // Auto-fix writes a different project key (`securityAutoPr`), so it gets its
  // own optimistic write rather than riding along with the schedule patch.
  const persistAutofix = async (next: SecurityAutofixConfig) => {
    if (saving) return;
    const prev = autofix;
    setAutofix(next);
    setSaving(true);
    try {
      const updated: any = await api.updateProject(projectId, {
        securityAutoPr: buildSecurityAutofixPatch(securityAutofixMode(next)),
      });
      setAutofix(readSecurityAutofixConfig(updated));
    } catch (err: any) {
      setAutofix(prev);
      onNotify?.(err?.message || 'Failed to update auto-fix setting', 'error');
    } finally {
      setSaving(false);
    }
  };

  if (!config || !hosted) return null;

  const onScheduleChange = (value: string) => {
    const next = nextScheduleConfig(config, value);
    if (next) persist(next);
  };
  const onTogglePush = () => {
    persist({ ...config, onPush: !config.onPush });
  };
  const onAutofixChange = (value: string) => {
    if (!autofix) return;
    const next = nextAutofixConfig(autofix, value);
    if (next) persistAutofix(next);
  };

  return (
    <div className="flex items-center gap-2" data-testid="security-schedule">
      <label className="flex items-center gap-1 text-[11px] text-gray-400">
        <CalendarClock size={12} className="text-gray-500" />
        Auto-scan
        <select
          value={config.schedule}
          onChange={(e) => onScheduleChange(e.target.value)}
          disabled={saving}
          data-testid="security-schedule-select"
          title="How often the dependency security scan runs automatically"
          className="bg-gray-800 border border-gray-700 rounded text-[11px] text-gray-200 px-1.5 py-1 disabled:opacity-50"
        >
          {config.schedule === '' ? <option value="">Default</option> : null}
          {SECURITY_SCHEDULE_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>
      </label>
      <label
        className="flex items-center gap-1 text-[11px] text-gray-400 cursor-pointer"
        title="Also run the scan on every push to the default branch"
      >
        <input
          type="checkbox"
          checked={config.onPush}
          onChange={onTogglePush}
          disabled={saving}
          data-testid="security-onpush-toggle"
          className="accent-emerald-500"
        />
        On push
      </label>
      {autofix ? (
        <label className="flex items-center gap-1 text-[11px] text-gray-400">
          <Wrench size={12} className="text-gray-500" />
          Auto-fix
          <select
            value={securityAutofixMode(autofix)}
            onChange={(e) => onAutofixChange(e.target.value)}
            disabled={saving}
            data-testid="security-autofix-select"
            title="Whether a scan that finds new vulnerable dependencies starts a session to fix them, and how far that fix ships on its own"
            className="bg-gray-800 border border-gray-700 rounded text-[11px] text-gray-200 px-1.5 py-1 disabled:opacity-50"
          >
            {SECURITY_AUTOFIX_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value} title={opt.title}>
                {opt.label}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      {/* Own the separator so it disappears with the control on non-hosted
          projects / during the initial load (no orphaned divider). */}
      <span className="w-px h-4 bg-gray-700 mx-1" />
    </div>
  );
}

// Per-project Security view. Lists dependency and scanner findings (secrets,
// code, IaC, cloud) by category tab, with each category's last scan state.
// Re-fetches when `refreshNonce` changes: App bumps it on kanban_update and on
// security_scan_update for this project. Lifts the dependency `openCounts` to
// the parent via `onOpenCounts` so the sidebar badge stays in sync.
// One page instance per project: every pending request, save and rollback of
// the previous project dies with its instance, so none can write into the
// project now shown.
export default function SecurityPage(props: any) {
  return <SecurityPageForProject key={props?.projectId ?? ''} {...props} />;
}

function SecurityPageForProject({
  projectId,
  refreshNonce,
  onOpenCounts,
  onNotify,
  onOpenFile,
  onOpenInfrastructure,
}: any) {
  const [findings, setFindings] = useState<any[]>([]);
  const [findingsResponse, setFindingsResponse] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<any>(null);
  const [statusFilter, setStatusFilter] = useState('open');
  const [severityFilter, setSeverityFilter] = useState('all');
  const [tab, setTab] = useState<SecurityTab>('all');
  // Run state and project config are tagged with the project they were loaded
  // for. Anything not loaded (yet, or after a failed request) for the current
  // project reads as null, never as defaults: actions that depend on the
  // project's settings stay off until the server has answered.
  const [runsState, setRunsState] = useState<{ projectId: string; data: any } | null>(null);
  const [projectState, setProjectState] = useState<{ projectId: string; data: any } | null>(null);
  const runs = runsState && runsState.projectId === projectId ? runsState.data : null;
  const project = projectState && projectState.projectId === projectId ? projectState.data : null;
  const setRuns = useCallback(
    (next: any) =>
      setRunsState((prev) => {
        const current = prev && prev.projectId === projectId ? prev.data : null;
        const data = typeof next === 'function' ? next(current) : next;
        return data ? { projectId, data } : null;
      }),
    [projectId],
  );
  const setProject = useCallback(
    (next: any) =>
      setProjectState((prev) => {
        const current = prev && prev.projectId === projectId ? prev.data : null;
        const data = typeof next === 'function' ? next(current) : next;
        return data ? { projectId, data } : null;
      }),
    [projectId],
  );
  const [savingSetting, setSavingSetting] = useState(false);
  const [scanStarting, setScanStarting] = useState(false);

  const activeStatus = STATUS_FILTERS.find((f: any) => f.key === statusFilter) || STATUS_FILTERS[0];
  const activeStatusRef = useRef(activeStatus.status);
  activeStatusRef.current = activeStatus.status;

  // Hold the latest onOpenCounts in a ref so `load`'s identity does NOT depend
  // on the parent's callback identity. App passes an inline callback whose
  // identity changes every render; if `load` depended on it, the effect below
  // would re-fire on every parent re-render and refetch in a loop.
  const onOpenCountsRef = useRef(onOpenCounts);
  onOpenCountsRef.current = onOpenCounts;

  // Each loader is called from several places (mount, refresh nonce, scan and
  // dismiss handlers) and its requests can resolve out of order. A generation
  // counter per loader lets only the newest request write state, so an older
  // snapshot (say, a scan still in progress) never replaces a newer one.
  const findingsGenRef = useRef(0);
  const runsGenRef = useRef(0);
  const projectGenRef = useRef(0);
  // False once this project's page unmounts: follow-up loads after an action
  // finishes are skipped instead of fetching for a project no longer shown.
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  // The project and filter whose findings are listed now. Board and scan updates reload the
  // same one in the background: a spinner in its place would unmount the cards
  // and collapse the finding being read.
  const listedRef = useRef<string | null>(null);

  const load = useCallback(
    async (signal?: any) => {
      const gen = ++findingsGenRef.current;
      const status = activeStatus.status;
      // A response for a filter that is no longer selected is stale too.
      const stale = () =>
        signal?.cancelled || gen !== findingsGenRef.current || status !== activeStatusRef.current;
      const listing = `${projectId} ${status ?? 'all'}`;
      if (listedRef.current !== listing) setLoading(true);
      setError(null);
      try {
        const data = await api.listSecurityFindings(projectId, status);
        if (stale()) return;
        const list = Array.isArray(data?.findings) ? data.findings : [];
        setFindings(sortFindings(list));
        listedRef.current = listing;
        setFindingsResponse(data);
        const counts = data?.openCounts || EMPTY_COUNTS;
        onOpenCountsRef.current?.(counts);
      } catch (err: any) {
        if (!stale()) setError(err.message || 'Failed to load security findings');
      } finally {
        if (!stale()) setLoading(false);
      }
    },
    [projectId, activeStatus.status],
  );

  // Run state loads apart from the findings so a failure here never hides them.
  const loadRuns = useCallback(
    async (signal?: any) => {
      const gen = ++runsGenRef.current;
      const stale = () => signal?.cancelled || gen !== runsGenRef.current;
      try {
        const data = await api.getSecurityScanRuns(projectId);
        if (!stale()) setRuns(data ?? null);
      } catch {
        if (!stale()) setRuns(null);
      }
    },
    [projectId, setRuns],
  );

  // Actions (dismiss, fix, scan, toggles) finish after the user may have
  // changed the status filter. Their refreshes go through these refs, which
  // always hold the loaders for the filter shown now, never the ones captured
  // when the action started.
  const loadRef = useRef(load);
  loadRef.current = load;
  const loadRunsRef = useRef(loadRuns);
  loadRunsRef.current = loadRuns;
  const refreshFindings = useCallback(
    () => (aliveRef.current ? loadRef.current() : Promise.resolve()),
    [],
  );
  const refreshRuns = useCallback(
    () => (aliveRef.current ? loadRunsRef.current() : Promise.resolve()),
    [],
  );

  useEffect(() => {
    const signal: Record<string, any> = { cancelled: false };
    load(signal);
    return () => {
      signal.cancelled = true;
    };
  }, [load, refreshNonce]);

  useEffect(() => {
    const signal: Record<string, any> = { cancelled: false };
    loadRuns(signal);
    return () => {
      signal.cancelled = true;
    };
  }, [loadRuns, refreshNonce]);

  useEffect(() => {
    let cancelled = false;
    const gen = ++projectGenRef.current;
    const stale = () => cancelled || gen !== projectGenRef.current;
    (async () => {
      try {
        const p = await api.getProject(projectId);
        if (!stale()) setProject(p ?? null);
      } catch {
        if (!stale()) setProject(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [projectId, setProject]);

  // Drop a dismissed finding locally (it leaves the Open view), then re-fetch so
  // the counts reflect the change; the dismiss endpoint emits no event.
  const handleDismissed = (id: any) => {
    if (!aliveRef.current) return;
    setFindings((prev: any) => prev.filter((f: any) => f.id !== id));
    refreshFindings();
  };

  // Rescan / Autofix / Fix all share one in-flight flag so they can't fire
  // concurrently. `scanMode` tracks which is running for its pending label.
  const [scanMode, setScanMode] = useState<any>(null); // null | 'rescan' | 'autofix' | 'fixall'

  const runScan = async (mode: any) => {
    if (scanMode) return;
    setScanMode(mode);
    try {
      const result = await api.runSecurityScan(projectId, { autoPr: mode === 'autofix' });
      const fixSession = result?.fixSession;
      if (mode === 'autofix') {
        const n = fixSession?.findingCount ?? 0;
        if (result?.fixSessionError) {
          onNotify?.(`Autofix: ${result.fixSessionError}`, 'error');
        } else {
          onNotify?.(
            fixSession
              ? fixSession.reused
                ? 'Autofix: a fix session is already running; see the sidebar'
                : `Autofix: started a session to resolve ${n} dependenc${n === 1 ? 'y' : 'ies'}; see the sidebar`
              : 'Autofix: no fixable findings to resolve',
            fixSession && !fixSession.reused ? 'success' : 'info',
          );
        }
      } else {
        const next = (result?.newFindings ?? 0) + (result?.reopened ?? 0);
        onNotify?.(
          next > 0 ? `Rescan complete: ${next} new/reopened finding(s)` : 'Rescan complete',
          'success',
        );
      }
      await Promise.all([refreshFindings(), refreshRuns()]);
    } catch (err: any) {
      onNotify?.(err.message || `Failed to ${mode === 'autofix' ? 'autofix' : 'rescan'}`, 'error');
    } finally {
      setScanMode(null);
    }
  };

  const fixAll = async (minSeverity: any) => {
    if (scanMode) return;
    setScanMode('fixall');
    try {
      const result = await api.fixAllSecurityFindings(projectId, {
        minSeverity,
        categories: fixCategoriesForTab(tab),
      });
      const message = fixAllMessage(result, minSeverity);
      onNotify?.(message.text, message.tone);
      await refreshFindings();
    } catch (err: any) {
      onNotify?.(err.message || 'Failed to start a fix session', 'error');
    } finally {
      setScanMode(null);
    }
  };

  const scanControl = scanNowControl(tab, runs);
  const cloudMissingProfile = scanControl.cloudMissingProfile;
  const scanning = scanStarting || scanInProgress(runs);
  const scanBlocked = scanControl.blocked;

  // Scan what the open tab shows, then fix it. Dependencies alone use the
  // synchronous scan, which reports the session it started; anything else scans
  // in the background and the sessions appear when it ends.
  const autofix = autofixControl(tab, runs);
  const runAutofix = async () => {
    if (scanning || scanMode || autofix.blocked) return;
    if (tab === 'dependency') return runScan('autofix');
    setScanMode('autofix');
    try {
      await api.startSecurityScan(projectId, autofix.categories, { autoPr: true });
      onNotify?.(autofixStartedMessage(autofix.categories), 'info');
    } catch (err: any) {
      onNotify?.(err?.message || 'Failed to autofix', 'error');
    } finally {
      await refreshRuns();
      setScanMode(null);
    }
  };

  // Scan the current tab's category, or every enabled category on All. The
  // request returns at once; the security_scan_update event refreshes the page
  // when it finishes.
  const scanNow = async () => {
    if (scanning || scanMode || scanBlocked) return;
    const categories = scanControl.categories;
    setScanStarting(true);
    try {
      await api.startSecurityScan(projectId, categories);
      onNotify?.(`Scan started: ${categories.map((c) => tabLabel(c)).join(', ')}`, 'info');
    } catch (err: any) {
      onNotify?.(err?.message || 'Failed to start the scan', 'error');
    } finally {
      await refreshRuns();
      setScanStarting(false);
    }
  };

  // Resolves true when the server saved the patch.
  const persistProjectSetting = async (
    patch: Record<string, unknown>,
    failure: string,
    key: 'securityScan' | 'securityAutoPr' = 'securityScan',
  ): Promise<boolean> => {
    setSavingSetting(true);
    // A save supersedes any project read still in flight.
    const gen = ++projectGenRef.current;
    try {
      const updated: any = await api.updateProject(projectId, { [key]: patch });
      if (updated && gen === projectGenRef.current) setProject(updated);
      return true;
    } catch (err: any) {
      onNotify?.(err?.message || failure, 'error');
      return false;
    } finally {
      setSavingSetting(false);
    }
  };

  const toggleCategory = async (category: SecurityCategory, enabled: boolean) => {
    if (savingSetting) return;
    // Optimistic: the runs response carries `enabled`, so flip it there. Older
    // /runs requests in flight must not undo the flip.
    runsGenRef.current += 1;
    setRuns((prev: any) => withCategoryEnabled(prev, category, enabled));
    await persistProjectSetting(
      buildSecurityCategoryPatch(category, enabled),
      'Failed to update scan categories',
    );
    await refreshRuns();
  };

  const aiTriage = readSecurityAiTriage(project);
  const toggleAiTriage = async (next: boolean) => {
    if (savingSetting) return;
    const before = project;
    setProject((prev: any) => ({
      ...(prev ?? {}),
      securityScan: { ...(prev?.securityScan ?? {}), aiTriage: next },
    }));
    const saved = await persistProjectSetting(
      buildSecurityAiTriagePatch(next),
      'Failed to update AI triage',
    );
    // A rejected save (e.g. 403 for a non-Admin) puts the persisted value back.
    if (!saved) {
      projectGenRef.current += 1;
      setProject(before);
    }
  };

  const autofixTab = isSecurityAutofixCategory(tab) ? tab : null;
  const tabAutofix = autofixTab ? readSecurityAutofixCategory(project, autofixTab) : false;
  const toggleTabAutofix = async (next: boolean) => {
    if (savingSetting || !autofixTab) return;
    const before = project;
    setProject((prev: any) => ({
      ...(prev ?? {}),
      securityAutoPr: {
        ...(prev?.securityAutoPr ?? {}),
        categories: { ...(prev?.securityAutoPr?.categories ?? {}), [autofixTab]: next },
      },
    }));
    const saved = await persistProjectSetting(
      buildSecurityAutofixCategoryPatch(autofixTab, next),
      'Failed to update auto-fix for this tab',
      'securityAutoPr',
    );
    if (!saved) {
      projectGenRef.current += 1;
      setProject(before);
    }
  };

  const saveSecretsAllowlist = async (next: unknown) => {
    if (savingSetting) return false;
    const saved = await persistProjectSetting(
      { secretsAllowlist: next },
      'Failed to update the secrets allowlist',
    );
    if (saved) await refreshFindings();
    return saved;
  };

  const tabCounts = openCountsByTab(findingsResponse);
  const inTab = filterFindingsByTab(findings, tab);
  const visible =
    severityFilter === 'all' ? inTab : inTab.filter((f: any) => f.severity === severityFilter);
  const totalCriticalHigh = openCriticalHigh(tabCounts.all);
  const severityCounts = countBySeverity(inTab);
  const showDependencyRescan = tabShowsDependencyRescan(tab);
  const showFixActions = tabShowsFixActions(tab);
  const showCloudConnect = tab === 'cloud' && cloudMissingProfile;
  const showTriageToggle = !!project && tabShowsAiTriage(tab);

  return (
    <div className="flex-1 flex flex-col min-h-0">
      <div className="flex items-center gap-3 px-4 py-3 border-b border-gray-800 bg-gray-900/50">
        <ShieldAlert size={16} className="text-amber-400" />
        <h2 className="text-sm font-medium text-gray-200">Security</h2>
        {totalCriticalHigh > 0 ? (
          <span
            data-testid="security-header-badge"
            className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-red-500/20 text-red-300 border border-red-500/40"
          >
            {totalCriticalHigh} open critical/high
          </span>
        ) : null}
        <div className="flex items-center gap-1 ml-auto flex-wrap justify-end">
          <ScheduleControl projectId={projectId} onNotify={onNotify} />
          {showFixActions ? (
            <>
              <FixAllMenu
                disabled={!!scanMode || scanning}
                busy={scanMode === 'fixall'}
                hint={`Start a session per category to resolve open findings, optionally by severity: ${fixCategoriesForTab(tab).map(tabLabel).join(', ')}`}
                onPick={(minSeverity: any) => fixAll(minSeverity)}
              />
              <button
                onClick={runAutofix}
                disabled={!!scanMode || scanning || autofix.blocked}
                data-testid="security-autofix"
                title={autofix.hint}
                className="flex items-center gap-1 text-[11px] px-2 py-1 rounded text-emerald-300 hover:bg-emerald-500/10 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
              >
                <Wrench size={12} className={scanMode === 'autofix' ? 'animate-pulse' : ''} />
                {scanMode === 'autofix' ? 'Fixing...' : 'Autofix'}
              </button>
            </>
          ) : null}
          {showDependencyRescan ? (
            <button
              onClick={() => runScan('rescan')}
              disabled={!!scanMode || scanning}
              data-testid="security-rescan"
              title="Re-run the dependency security scan now"
              className="flex items-center gap-1 text-[11px] px-2 py-1 rounded text-gray-300 hover:bg-gray-800 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
            >
              <RefreshCw size={12} className={scanMode === 'rescan' ? 'animate-spin' : ''} />
              {scanMode === 'rescan' ? 'Scanning...' : 'Rescan'}
            </button>
          ) : null}
          <button
            onClick={scanNow}
            disabled={scanning || !!scanMode || scanBlocked}
            data-testid="security-scan-now"
            title={scanControl.hint}
            className="flex items-center gap-1 text-[11px] px-2 py-1 rounded border border-gray-700 text-gray-200 hover:bg-gray-800 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
          >
            <Radar size={12} className={scanning ? 'animate-pulse' : ''} />
            {scanning ? 'Scanning...' : scanControl.label}
          </button>
          <span className="w-px h-4 bg-gray-700 mx-1" />
          {STATUS_FILTERS.map((f: any) => (
            <button
              key={f.key}
              onClick={() => setStatusFilter(f.key)}
              data-testid={`status-filter-${f.key}`}
              className={`text-[11px] px-2 py-1 rounded transition-colors ${
                statusFilter === f.key
                  ? 'bg-gray-700 text-gray-200'
                  : 'text-gray-500 hover:text-gray-300 hover:bg-gray-800'
              }`}
            >
              {f.label}
            </button>
          ))}
        </div>
      </div>

      {runs?.categories?.live_site && (
        <p
          className="border-b border-gray-800 px-4 py-2 text-[11px] text-gray-400"
          data-testid="security-self-running-note"
        >
          {SELF_RUNNING_SCAN_NOTE}
        </p>
      )}
      <SecurityCategoryTabs active={tab} counts={tabCounts} runs={runs} onChange={setTab} />

      {runs ? (
        tab === 'all' ? (
          <AllCategoriesRunSummary runs={runs} onSelect={setTab} />
        ) : (
          <CategoryRunHeader
            runs={runs}
            category={tab}
            canToggle={!!project}
            savingToggle={savingSetting}
            onToggleEnabled={toggleCategory}
          />
        )
      ) : null}

      {autofixTab && project?.gitHost === 'agenthub' && hasAutofixSettings(project) ? (
        <AutofixTabToggle
          label={tabLabel(autofixTab)}
          enabled={tabAutofix}
          saving={savingSetting}
          onChange={toggleTabAutofix}
        />
      ) : null}

      {showTriageToggle ? (
        <AiTriageToggle enabled={aiTriage} saving={savingSetting} onChange={toggleAiTriage} />
      ) : null}

      {project && tab === 'secret' ? (
        <SecretsAllowlistPanel
          projectId={projectId}
          project={project}
          refreshKey={runs}
          saving={savingSetting}
          onSave={saveSecretsAllowlist}
        />
      ) : null}

      {showCloudConnect ? null : (
        <div className="flex items-center gap-1 px-4 py-2 border-b border-gray-800 bg-gray-900/30 flex-wrap">
          <span className="text-[11px] text-gray-600 mr-1">Severity</span>
          {SEVERITY_FILTERS.map((f: any) => (
            <button
              key={f.key}
              onClick={() => setSeverityFilter(f.key)}
              data-testid={`severity-filter-${f.key}`}
              className={`inline-flex items-center gap-1 text-[11px] px-2 py-1 rounded transition-colors ${
                severityFilter === f.key
                  ? 'bg-gray-700 text-gray-200'
                  : 'text-gray-500 hover:text-gray-300 hover:bg-gray-800'
              }`}
            >
              {f.label}
              <span
                data-testid={`severity-count-${f.key}`}
                className={`text-[10px] font-semibold px-1 rounded-full min-w-[1rem] text-center ${
                  severityFilter === f.key
                    ? 'bg-gray-900/60 text-gray-200'
                    : 'bg-gray-800 text-gray-500'
                }`}
              >
                {severityCounts[f.key] ?? 0}
              </span>
            </button>
          ))}
        </div>
      )}

      <div className="flex-1 overflow-y-auto">
        {showCloudConnect ? (
          <ConnectAwsEmptyState onOpenInfrastructure={onOpenInfrastructure} />
        ) : loading ? (
          <div className="flex items-center justify-center h-full text-gray-500">
            <div className="animate-spin w-5 h-5 border-2 border-gray-600 border-t-gray-300 rounded-full" />
          </div>
        ) : error ? (
          <div className="flex items-center justify-center h-full text-gray-500">
            <div className="text-center">
              <AlertCircle size={32} className="mx-auto mb-2 text-red-400" />
              <p className="text-sm text-red-400">{error}</p>
            </div>
          </div>
        ) : visible.length === 0 ? (
          <div
            data-testid="security-empty"
            className="flex flex-col items-center justify-center h-full text-gray-600 py-20 px-6 text-center"
          >
            <ShieldCheck size={36} className="mb-3 text-gray-700" />
            <p className="text-sm">No security findings</p>
            <p className="text-xs text-gray-700 mt-1 max-w-md">{SECURITY_EMPTY_HINT[tab]}</p>
          </div>
        ) : (
          <div className="p-3 space-y-2 max-w-5xl mx-auto">
            {visible.map((finding: any) =>
              findingCategory(finding) === 'dependency' ? (
                <DependencyFindingCard
                  key={finding.id}
                  finding={finding}
                  projectId={projectId}
                  onDismissed={handleDismissed}
                  onFixed={() => {
                    refreshFindings();
                  }}
                  onNotify={onNotify}
                />
              ) : (
                <ScanFindingCard
                  key={finding.id}
                  finding={finding}
                  projectId={projectId}
                  onDismissed={handleDismissed}
                  onNotify={onNotify}
                  onOpenFile={onOpenFile}
                />
              ),
            )}
          </div>
        )}
      </div>
    </div>
  );
}

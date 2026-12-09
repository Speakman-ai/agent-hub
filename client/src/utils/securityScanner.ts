// Pure mapping for the Security page: category tabs, open counts, scan run
// state, and the parts of a scanner finding the detail view shows. Kept free
// of React so the web page and the mobile screen can share the same rules.
//
// Shapes mirror GET /api/projects/:id/security-audit/findings and /runs
// (server/routes/security-audit.ts).

export type SecurityCategory = 'dependency' | 'secret' | 'code' | 'iac' | 'cloud';
export type SecurityTab = 'all' | SecurityCategory;
export type SecuritySeverity = 'critical' | 'high' | 'medium' | 'low' | 'unknown';

export const SECURITY_CATEGORIES: readonly SecurityCategory[] = [
  'dependency',
  'secret',
  'code',
  'iac',
  'cloud',
];

export const SECURITY_TABS: ReadonlyArray<{ key: SecurityTab; label: string }> = [
  { key: 'all', label: 'All' },
  { key: 'dependency', label: 'Dependencies' },
  { key: 'secret', label: 'Secrets' },
  { key: 'code', label: 'Code' },
  { key: 'iac', label: 'IaC' },
  { key: 'cloud', label: 'Cloud' },
];

export const SEVERITY_ORDER: readonly SecuritySeverity[] = [
  'critical',
  'high',
  'medium',
  'low',
  'unknown',
];

export type SeverityCounts = Record<SecuritySeverity, number>;

export function emptySeverityCounts(): SeverityCounts {
  return { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 };
}

export function tabLabel(tab: SecurityTab): string {
  return SECURITY_TABS.find((t) => t.key === tab)?.label ?? tab;
}

export function isSecurityCategory(value: unknown): value is SecurityCategory {
  return typeof value === 'string' && (SECURITY_CATEGORIES as readonly string[]).includes(value);
}

/** A finding's category. Rows from before the merged list carry none and are dependencies. */
export function findingCategory(finding: any): SecurityCategory {
  return isSecurityCategory(finding?.category) ? finding.category : 'dependency';
}

export function filterFindingsByTab<T>(list: T[], tab: SecurityTab): T[] {
  if (!Array.isArray(list)) return [];
  if (tab === 'all') return list;
  return list.filter((f) => findingCategory(f) === tab);
}

function normalizeCounts(raw: any): SeverityCounts {
  const out = emptySeverityCounts();
  if (!raw || typeof raw !== 'object') return out;
  for (const s of SEVERITY_ORDER) {
    const n = Number(raw[s]);
    if (Number.isFinite(n) && n > 0) out[s] = n;
  }
  return out;
}

/**
 * Open counts by severity for every tab. `countsByCategory` comes from the
 * findings response; `openCounts` (dependency only) fills in when a server
 * predates the per-category map.
 */
export function openCountsByTab(response: any): Record<SecurityTab, SeverityCounts> {
  const byCategory = response?.countsByCategory;
  const result = { all: emptySeverityCounts() } as Record<SecurityTab, SeverityCounts>;
  for (const c of SECURITY_CATEGORIES) {
    const raw =
      byCategory && typeof byCategory === 'object'
        ? byCategory[c]
        : c === 'dependency'
          ? response?.openCounts
          : null;
    result[c] = normalizeCounts(raw);
    for (const s of SEVERITY_ORDER) result.all[s] += result[c][s];
  }
  return result;
}

export function totalCount(counts: SeverityCounts | null | undefined): number {
  if (!counts) return 0;
  return SEVERITY_ORDER.reduce((sum, s) => sum + (counts[s] || 0), 0);
}

/** One scanner's latest run as /runs returns it. */
export interface ScanRunDto {
  id: string;
  category: SecurityCategory;
  scanner: string;
  status: 'succeeded' | 'failed' | 'unavailable';
  started_at: number;
  finished_at: number;
  duration_ms?: number;
  finding_count: number;
  tool_version: string | null;
  error: string | null;
  unavailable_reason: string | null;
  not_evaluated: Array<{ ruleId: string; reason: string }>;
}

export type CategoryRunStatus =
  | 'never'
  | 'running'
  | 'succeeded'
  | 'partial'
  | 'failed'
  | 'unavailable';

export interface CategoryRunState {
  category: SecurityCategory;
  enabled: boolean;
  status: CategoryRunStatus;
  /** Finish time of the newest run in the category, ms. */
  lastRunAt: number | null;
  /** Distinct engine versions, e.g. `gitleaks 8.21.2`. */
  toolVersions: string[];
  /** Errors of failed scanners, prefixed with the scanner when there are several. */
  errors: string[];
  /** Why the engine cannot run here (binary missing, no AWS profile). */
  unavailableReason: string | null;
  notEvaluated: Array<{ ruleId: string; reason: string }>;
}

function toolFor(runs: any, category: SecurityCategory): any {
  const tools = Array.isArray(runs?.tools) ? runs.tools : [];
  return tools.find((t: any) => Array.isArray(t?.categories) && t.categories.includes(category));
}

/**
 * Collapse the latest run of each scanner in a category into one state. A
 * category with several scanners (secrets: built-in rules and repo rules) is
 * `partial` when one failed and another succeeded, `failed` when none did.
 */
export function categoryRunState(runs: any, category: SecurityCategory): CategoryRunState {
  const entry = runs?.categories?.[category];
  const latest: ScanRunDto[] = Array.isArray(entry?.latest) ? entry.latest : [];
  const tool = toolFor(runs, category);
  const running =
    Array.isArray(runs?.inProgress?.categories) && runs.inProgress.categories.includes(category);

  const lastRunAt = latest.reduce<number | null>(
    (max, r) =>
      typeof r.finished_at === 'number' && (max === null || r.finished_at > max)
        ? r.finished_at
        : max,
    null,
  );
  const toolVersions = Array.from(
    new Set(latest.map((r) => r.tool_version).filter((v): v is string => !!v)),
  );
  const failed = latest.filter((r) => r.status === 'failed');
  const succeeded = latest.filter((r) => r.status === 'succeeded');
  const unavailable = latest.filter((r) => r.status === 'unavailable');
  const errors = failed.map((r) => {
    const msg = r.error || 'unknown error';
    return failed.length > 1 || latest.length > 1 ? `${r.scanner}: ${msg}` : msg;
  });
  const notEvaluated = latest.flatMap((r) =>
    Array.isArray(r.not_evaluated) ? r.not_evaluated : [],
  );

  // Current availability wins over history: a scanner removed after a good
  // run must say so now, with the old run time still shown.
  const toolMissing = !!tool && tool.available === false;
  let status: CategoryRunStatus;
  if (running) status = 'running';
  else if (toolMissing) status = 'unavailable';
  else if (latest.length === 0) status = 'never';
  else if (succeeded.length > 0 && failed.length > 0) status = 'partial';
  else if (failed.length > 0) status = 'failed';
  else if (succeeded.length > 0) status = 'succeeded';
  else status = 'unavailable';

  const runReason = unavailable.find((r) => r.unavailable_reason)?.unavailable_reason ?? null;
  const unavailableReason =
    status === 'unavailable' || (status === 'running' && toolMissing)
      ? toolMissing
        ? (tool?.reason ?? runReason)
        : runReason
      : null;

  return {
    category,
    // Only the server's answer counts; a category it did not report is not on.
    enabled: entry?.enabled === true,
    status,
    lastRunAt,
    toolVersions,
    errors,
    unavailableReason,
    notEvaluated,
  };
}

/**
 * Whether the project has no AWS monitoring profile, so the Cloud tab shows
 * the Infrastructure link instead of a cloud section. Unknown (no /runs data
 * yet) is not treated as missing.
 */
export function cloudNeedsInfraProfile(runs: any): boolean {
  const aws = toolFor(runs, 'cloud');
  return !!aws && aws.available === false;
}

/** Categories a Scan now click sends: the tab's own, or every enabled one on All. */
export function scanCategoriesForTab(tab: SecurityTab, runs: any): SecurityCategory[] {
  if (tab !== 'all') return [tab];
  // Empty when every category is off, or when the settings are not known
  // (no /runs answer): never guess, since the server scans what it is sent.
  const categories = runs?.categories;
  if (!categories || typeof categories !== 'object') return [];
  return SECURITY_CATEGORIES.filter((c) => categories[c] && categories[c].enabled !== false);
}

export function scanInProgress(runs: any): boolean {
  return !!runs?.inProgress;
}

/** Whether a WebSocket message is a scan start/finish for this project. */
export function isSecurityScanEvent(msg: any, projectId: string | null | undefined): boolean {
  return !!msg && msg.type === 'security_scan_update' && !!projectId && msg.projectId === projectId;
}

export interface FindingDescriptionParts {
  /** Description without the fix hint. */
  summary: string;
  fixHint: string | null;
  cwes: string[];
}

/**
 * Split a scanner description into what is wrong and how to fix it. The
 * scanners append `Fix: <hint>`; SAST rules also carry `(CWE-89: ...)`.
 */
export function parseFindingDescription(description: unknown): FindingDescriptionParts {
  const text = typeof description === 'string' ? description.trim() : '';
  const cwes = Array.from(new Set(text.match(/CWE-\d+/g) ?? []));
  const idx = text.search(/(^|\s)Fix:\s/);
  if (idx === -1) return { summary: text, fixHint: null, cwes };
  const summary = text.slice(0, idx).trim();
  const fixHint = text
    .slice(idx)
    .replace(/^\s*Fix:\s*/, '')
    .trim();
  return { summary, fixHint: fixHint || null, cwes };
}

export interface ControlChip {
  id: string;
  framework: 'SOC 2' | 'CIS' | 'Other';
  label: string;
}

/** `SOC2-CC6.1` → SOC 2 CC6.1, `CIS-AWS-1.14` → CIS AWS 1.14. */
export function controlChips(controls: unknown): ControlChip[] {
  if (!Array.isArray(controls)) return [];
  const out: ControlChip[] = [];
  for (const raw of controls) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const id = raw.trim();
    if (/^SOC2-/i.test(id)) {
      out.push({ id, framework: 'SOC 2', label: `SOC 2 ${id.slice(5)}` });
    } else if (/^CIS-/i.test(id)) {
      out.push({ id, framework: 'CIS', label: id.replace(/-/g, ' ') });
    } else {
      out.push({ id, framework: 'Other', label: id });
    }
  }
  return out;
}

/** Region of a cloud resource: the ARN's region field, or `<account>/<region>`. */
export function cloudResourceRegion(resource: unknown): string | null {
  if (typeof resource !== 'string' || !resource) return null;
  if (resource.startsWith('arn:')) {
    const region = resource.split(':')[3];
    return region || null;
  }
  const parts = resource.split('/');
  if (parts.length >= 2 && /^[a-z]{2}(-[a-z]+)+-\d$/.test(parts[1])) return parts[1];
  return null;
}

export function findingLocationLabel(finding: any): string | null {
  if (!finding?.file_path) return null;
  return finding.line ? `${finding.file_path}:${finding.line}` : finding.file_path;
}

export const TRIAGE_VERDICTS: Record<string, { label: string; className: string }> = {
  likely_real: {
    label: 'Likely real',
    className: 'bg-red-500/15 text-red-300 border-red-500/40',
  },
  likely_false_positive: {
    label: 'Likely false positive',
    className: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40',
  },
  needs_review: {
    label: 'Needs review',
    className: 'bg-amber-500/15 text-amber-300 border-amber-500/40',
  },
};

export function triageVerdict(triage: any): { label: string; className: string } | null {
  if (!triage || typeof triage !== 'object') return null;
  return (
    TRIAGE_VERDICTS[triage.verdict] ?? {
      label: String(triage.verdict || 'Triaged'),
      className: 'bg-gray-700/30 text-gray-300 border-gray-600/50',
    }
  );
}

/** Whether Fix with agent applies. Cloud findings are fixed in AWS, not by a session. */
export function canFixWithAgent(finding: any): boolean {
  const category = findingCategory(finding);
  return finding?.status === 'open' && category !== 'cloud' && category !== 'dependency';
}

/** One plain line for a category's run state, as the page header shows it. */
export function runStatusText(state: CategoryRunState): string {
  switch (state.status) {
    case 'running':
      return 'Scanning';
    case 'never':
      return 'Not scanned yet';
    case 'succeeded':
      return 'Last scan succeeded';
    case 'partial':
      return 'Some scanners failed';
    case 'failed':
      return state.errors.length === 1 ? `Scan failed: ${state.errors[0]}` : 'Scan failed';
    case 'unavailable':
      return state.category === 'cloud'
        ? 'AWS is not connected for this project'
        : 'Scanner not installed on this Hub';
  }
}

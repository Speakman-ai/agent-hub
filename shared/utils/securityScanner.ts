// Pure mapping for the Security page (web) and Security screen (mobile):
// category tabs, open counts, scan run state, the Scan now control, project
// setting patches, and the parts of a scanner finding the detail view shows.
// Platform-free so both clients apply the same rules.
//
// Shapes mirror GET /api/projects/:id/security-audit/findings and /runs
// (server/routes/security-audit.ts).

export type SecurityCategory = 'dependency' | 'secret' | 'code' | 'iac' | 'cloud' | 'live_site';
export type SecurityTab = 'all' | SecurityCategory;
export type SecuritySeverity = 'critical' | 'high' | 'medium' | 'low' | 'unknown';

/** What every project is scanned for. {@link securityCategories} adds Live site where it exists. */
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

const LIVE_SITE_TAB = { key: 'live_site', label: 'Live site' } as const;

/**
 * Only a project created with the self-running option has an app Agent Hub hosts, so the
 * server reports the category for no other one, and nothing about it is shown there.
 */
const hasLiveSite = (runs: any): boolean => !!runs?.categories?.live_site;

/** The categories of the project `runs` (the /runs answer) is about. */
export const securityCategories = (runs: any): readonly SecurityCategory[] =>
  hasLiveSite(runs) ? [...SECURITY_CATEGORIES, 'live_site'] : SECURITY_CATEGORIES;

/** The tabs of the project `runs` is about. */
export const securityTabs = (runs: any): ReadonlyArray<{ key: SecurityTab; label: string }> =>
  hasLiveSite(runs) ? [...SECURITY_TABS, LIVE_SITE_TAB] : SECURITY_TABS;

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
  return [...SECURITY_TABS, LIVE_SITE_TAB].find((t) => t.key === tab)?.label ?? tab;
}

export function isSecurityCategory(value: unknown): value is SecurityCategory {
  return (
    value === 'live_site' ||
    (typeof value === 'string' && (SECURITY_CATEGORIES as readonly string[]).includes(value))
  );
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
  const categories = securityCategories({ categories: byCategory });
  for (const c of categories) {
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
  /**
   * Engines of the category that cannot run here while another can (iac
   * without zizmor): what they cover went unscanned. Empty otherwise.
   */
  missingEngines: string[];
  notEvaluated: Array<{ ruleId: string; reason: string }>;
}

/** Every engine the server lists for a category (iac has trivy, zizmor and opengrep). */
function toolsFor(runs: any, category: SecurityCategory): any[] {
  const tools = Array.isArray(runs?.tools) ? runs.tools : [];
  return tools.filter((t: any) => Array.isArray(t?.categories) && t.categories.includes(category));
}

function toolFor(runs: any, category: SecurityCategory): any {
  return toolsFor(runs, category)[0];
}

/**
 * Collapse the latest run of each scanner in a category into one state. A
 * category with several scanners (secrets: built-in rules and repo rules) is
 * `partial` when one failed and another succeeded, or when one ran and
 * another is not installed (`missingEngines`), and `failed` when none did.
 */
export function categoryRunState(runs: any, category: SecurityCategory): CategoryRunState {
  const entry = runs?.categories?.[category];
  const latest: ScanRunDto[] = Array.isArray(entry?.latest) ? entry.latest : [];
  const tools = toolsFor(runs, category);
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
  // run must say so now, with the old run time still shown. A category with
  // several engines is unavailable only when none of them can run.
  const toolMissing = tools.length > 0 && tools.every((t) => t?.available === false);
  const toolReason =
    Array.from(
      new Set(tools.map((t) => t?.reason).filter((r): r is string => typeof r === 'string' && !!r)),
    ).join('; ') || null;
  // Some engines missing while others run: the current tool list wins (an
  // engine removed after a good run counts); without one, the runs say.
  const missingEngines = toolMissing
    ? []
    : tools.length > 0
      ? Array.from(
          new Set(
            tools
              .filter((t) => t?.available === false)
              .map((t) =>
                typeof t?.reason === 'string' && t.reason
                  ? t.reason
                  : `${String(t?.engine ?? 'scanner')} not installed`,
              ),
          ),
        )
      : succeeded.length + failed.length > 0
        ? Array.from(
            new Set(unavailable.map((r) => r.unavailable_reason || `${r.scanner} not installed`)),
          )
        : [];
  let status: CategoryRunStatus;
  if (running) status = 'running';
  else if (toolMissing) status = 'unavailable';
  else if (latest.length === 0) status = 'never';
  else if (succeeded.length > 0 && failed.length > 0) status = 'partial';
  else if (succeeded.length > 0 && failed.length === 0 && missingEngines.length > 0)
    status = 'partial';
  else if (failed.length > 0) status = 'failed';
  else if (succeeded.length > 0) status = 'succeeded';
  else status = 'unavailable';

  const runReason = unavailable.find((r) => r.unavailable_reason)?.unavailable_reason ?? null;
  const unavailableReason =
    status === 'unavailable' || (status === 'running' && toolMissing)
      ? toolMissing
        ? (toolReason ?? runReason)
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
    missingEngines,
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
  return securityCategories(runs).filter((c) => categories[c] && categories[c].enabled !== false);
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

export type TriageTone = 'danger' | 'success' | 'warning' | 'neutral';

export interface TriageVerdictMeta {
  label: string;
  /** How the verdict is tinted: each client maps the tone to its own colors. */
  tone: TriageTone;
}

export const TRIAGE_VERDICTS: Record<string, TriageVerdictMeta> = {
  likely_real: { label: 'Likely real', tone: 'danger' },
  likely_false_positive: { label: 'Likely false positive', tone: 'success' },
  needs_review: { label: 'Needs review', tone: 'warning' },
};

export function triageVerdict(triage: any): TriageVerdictMeta | null {
  if (!triage || typeof triage !== 'object') return null;
  return (
    TRIAGE_VERDICTS[triage.verdict] ?? {
      label: String(triage.verdict || 'Triaged'),
      tone: 'neutral',
    }
  );
}

/**
 * Findings about the certificate of the site. Agent Hub issues and renews it, so there is
 * nothing to change in the app's repository.
 */
export const isHubManagedRule = (ruleId: unknown): boolean =>
  typeof ruleId === 'string' && ruleId.startsWith('tls-');

/** Whether Fix with agent applies. Cloud findings are fixed in AWS, not by a session. */
export function canFixWithAgent(finding: any): boolean {
  const category = findingCategory(finding);
  const tracking = findingTracking(finding);
  // No scan finds it any more, so there is nothing to repair until one does.
  if (tracking?.state === 'fix_unverified' && tracking.scanStatus === 'fixed') return false;
  if (category === 'live_site' && isHubManagedRule(finding?.rule_id)) return false;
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
      return state.errors.length > 0
        ? 'Some scanners failed'
        : 'Some scanners not installed on this Hub';
    case 'failed':
      return state.errors.length === 1 ? `Scan failed: ${state.errors[0]}` : 'Scan failed';
    case 'unavailable':
      if (state.category === 'live_site') return 'The site could not be checked';
      return state.category === 'cloud'
        ? 'AWS is not connected for this project'
        : 'Scanner not installed on this Hub';
  }
}

/**
 * Short state for one category in the All tab summary. `formatTime` renders
 * the last run time the way the client shows relative times.
 */
export function runSummaryLabel(
  state: CategoryRunState,
  formatTime: (ms: number) => string,
): string {
  switch (state.status) {
    case 'running':
      return 'scanning';
    case 'unavailable':
      return 'unavailable';
    case 'failed':
      return 'failed';
    case 'partial':
      return state.errors.length > 0 ? 'failed' : 'partly scanned';
    default:
      return state.lastRunAt ? formatTime(state.lastRunAt) : 'not scanned';
  }
}

export function notEvaluatedLabel(count: number): string {
  return `${count} check${count === 1 ? '' : 's'} not evaluated`;
}

export interface ScanNowControl {
  /** Categories the click sends. */
  categories: SecurityCategory[];
  /** The /runs answer for the project has not arrived, so All has no categories yet. */
  settingsUnknown: boolean;
  noEnabledCategories: boolean;
  cloudMissingProfile: boolean;
  /** Scan now cannot be pressed for a reason other than a scan running. */
  blocked: boolean;
  label: string;
  /** Why the button is off, or what it does. */
  hint: string;
}

/** Everything the Scan now button needs for a tab, from the /runs response. */
export function scanNowControl(tab: SecurityTab, runs: any): ScanNowControl {
  const cloudMissingProfile = cloudNeedsInfraProfile(runs);
  // On All the categories come from the project's saved toggles, so the scan
  // waits until /runs has answered for this project.
  const settingsUnknown = tab === 'all' && !runs?.categories;
  const categories = scanCategoriesForTab(tab, runs);
  const noEnabledCategories = tab === 'all' && !settingsUnknown && categories.length === 0;
  const blocked =
    (tab === 'cloud' && cloudMissingProfile) || settingsUnknown || noEnabledCategories;
  const hint = settingsUnknown
    ? 'Scan settings have not loaded yet. Reload the page if this persists.'
    : noEnabledCategories
      ? 'No categories are enabled. Turn one on in its tab, or scan a single category from its tab.'
      : tab === 'all'
        ? 'Scan every enabled category now'
        : `Scan ${tabLabel(tab)} now`;
  return {
    categories,
    settingsUnknown,
    noEnabledCategories,
    cloudMissingProfile,
    blocked,
    label: tab === 'all' ? 'Scan now' : `Scan ${tabLabel(tab)}`,
    hint,
  };
}

/** Tabs whose findings AI triage covers, so the toggle shows there. */
export function tabShowsAiTriage(tab: SecurityTab): boolean {
  return tab === 'all' || tab === 'secret' || tab === 'code' || tab === 'iac';
}

/** Categories an agent session can fix. Cloud findings are fixed in AWS. */
export const FIXABLE_CATEGORIES: readonly SecurityCategory[] = [
  'dependency',
  'secret',
  'code',
  'iac',
];

/** Categories Fix all covers on a tab: the tab's own, or every fixable one on All. */
export function fixCategoriesForTab(tab: SecurityTab): SecurityCategory[] {
  return FIXABLE_CATEGORIES.filter((c) => tab === 'all' || c === tab);
}

/** Fix all and Autofix show wherever an agent can fix something. */
export function tabShowsFixActions(tab: SecurityTab): boolean {
  return fixCategoriesForTab(tab).length > 0;
}

export interface AutofixControl {
  /** Categories the click scans and then fixes. */
  categories: SecurityCategory[];
  blocked: boolean;
  hint: string;
}

/** Everything the Autofix button needs for a tab, from the /runs response. */
export function autofixControl(tab: SecurityTab, runs: any): AutofixControl {
  const scan = scanNowControl(tab, runs);
  const categories = scan.categories.filter((c) => FIXABLE_CATEGORIES.includes(c));
  const blocked = scan.blocked || categories.length === 0;
  const names = categories.map((c) => tabLabel(c)).join(', ');
  return {
    categories,
    blocked,
    hint: scan.blocked
      ? scan.hint
      : blocked
        ? 'No category an agent can fix is enabled.'
        : `Rescan, then start a session per category to fix open findings: ${names}`,
  };
}

/** Message once an Autofix of `categories` has started its scan. */
export function autofixStartedMessage(categories: SecurityCategory[]): string {
  const names = categories.map((c) => tabLabel(c)).join(', ');
  return categories.length === 1
    ? `Autofix: scanning ${names}. A fix session starts after the scan if it finds something to fix.`
    : `Autofix: scanning ${names}. A fix session starts after the scan for each one where it finds something to fix.`;
}

function findingNoun(category: SecurityCategory, count: number): string {
  const one = count === 1;
  if (category === 'dependency') return one ? 'dependency' : 'dependencies';
  if (category === 'secret') return one ? 'secret' : 'secrets';
  return `${tabLabel(category)} finding${one ? '' : 's'}`;
}

/** Message and tone for a Fix all answer, which has one session per category. */
export function fixAllMessage(
  result: any,
  minSeverity: string | null,
): { text: string; tone: 'success' | 'info' | 'error' } {
  const scope = minSeverity ? `${minSeverity}+ ` : '';
  const sessions: any[] = Array.isArray(result?.sessions) ? result.sessions : [];
  const skipped: any[] = Array.isArray(result?.skipped) ? result.skipped : [];
  const started = sessions.filter((s) => !s.reused);
  const reused = sessions.filter((s) => s.reused);
  const parts: string[] = [];
  if (started.length > 0) {
    const what = started
      .map((s) => `${s.findingCount} ${scope}${findingNoun(s.category, s.findingCount)}`)
      .join(', ');
    parts.push(
      `Started ${started.length === 1 ? 'a session' : `${started.length} sessions`} to resolve ${what}.`,
    );
    const omitted = started.reduce((sum, s) => sum + (Number(s.omittedCount) || 0), 0);
    if (omitted > 0) parts.push(`${omitted} more left for the next Fix all.`);
  }
  if (reused.length > 0) {
    parts.push(
      `A fix session is already running for ${reused.map((s) => tabLabel(s.category)).join(', ')}.`,
    );
  }
  for (const s of skipped) parts.push(`${tabLabel(s.category)} not started: ${s.error}`);
  if (parts.length === 0) return { text: `No ${scope}findings to resolve.`, tone: 'info' };
  return {
    text: parts.join(' '),
    tone: skipped.length > 0 ? 'error' : started.length > 0 ? 'success' : 'info',
  };
}

/** The dependency-only Rescan shows on these tabs. */
export function tabShowsDependencyRescan(tab: SecurityTab): boolean {
  return tab === 'all' || tab === 'dependency';
}

export const SECURITY_EMPTY_HINT: Record<SecurityTab, string> = {
  all: 'Vulnerable dependencies, leaked secrets, risky code, IaC misconfigurations and cloud issues appear here, most severe first.',
  dependency: 'Vulnerable dependencies appear here, most severe first.',
  secret: 'Hardcoded keys, tokens and passwords in the repository appear here.',
  code: 'Injection, command execution, SSRF and similar code issues appear here.',
  iac: 'Terraform, Dockerfile, Kubernetes, compose and workflow misconfigurations appear here.',
  cloud: 'AWS posture issues from the project monitoring profile appear here.',
  live_site:
    'Problems with the certificate, headers, cookies and pages of the public site appear here.',
};

/** Message after Fix with agent on a scanner finding. */
export function fixWithAgentMessage(result: any): string {
  return result?.reused
    ? 'A fix session for this finding is already running.'
    : 'Started a session to fix this finding.';
}

/**
 * `securityScan` PATCH body that turns one scan category on or off for
 * scheduled and push scans. The server merges `categories` per key, so the
 * other categories and the schedule are left alone.
 */
export function buildSecurityCategoryPatch(
  category: SecurityCategory,
  enabled: boolean,
): { categories: Partial<Record<string, boolean>> } {
  return { categories: { [category]: enabled } };
}

/** Whether AI triage is on for the project. Off unless explicitly true. */
export function readSecurityAiTriage(project: unknown): boolean {
  const raw = (project as { securityScan?: { aiTriage?: unknown } } | null | undefined)
    ?.securityScan;
  return raw?.aiTriage === true;
}

/** `securityScan` PATCH body for the AI triage toggle. */
export function buildSecurityAiTriagePatch(enabled: boolean): { aiTriage: boolean } {
  return { aiTriage: enabled };
}

/** Run state with one category's `enabled` flipped, for an optimistic toggle. */
export function withCategoryEnabled(runs: any, category: SecurityCategory, enabled: boolean): any {
  if (!runs?.categories?.[category]) return runs;
  return {
    ...runs,
    categories: { ...runs.categories, [category]: { ...runs.categories[category], enabled } },
  };
}

/**
 * Text for a failed Fix with agent. A cloud finding answers 409 with
 * `guidance` (what to change in AWS), which is worth more than the error.
 */
export function fixFailureText(err: any): string {
  const message = typeof err?.message === 'string' && err.message ? err.message : null;
  const guidance = typeof err?.body?.guidance === 'string' ? err.body.guidance.trim() : '';
  const base = message ?? 'Failed to start a fix session';
  return guidance ? `${base}\n\n${guidance}` : base;
}

/** Under the title of the Security page of a self-running project. */
export const SELF_RUNNING_SCAN_NOTE =
  'Every category that is on is scanned on this schedule and after each production deploy. Critical and high findings get a card, and a fix for a critical one starts by itself unless the project is paused, at a cap or waits for your approval.';

/** What Agent Hub does by itself about a critical finding of a self-running project. */
export interface SecurityAutomaticFix {
  /** `unverified`: merged, and no scan can tell whether it worked. */
  state: 'waiting' | 'asked' | 'running' | 'merged' | 'unverified' | 'next_epic' | 'person';
  /** In full sentences. */
  text: string;
  sessionId: string | null;
  cardId: string | null;
}

/**
 * How a finding of a self-running project stands. `fix_unverified`: a fix was merged, and
 * no scan has confirmed yet that it worked. Only a confirmed one is `fixed`.
 */
export type SecurityFindingState =
  | 'open'
  | 'fix_in_progress'
  | 'fix_unverified'
  | 'fixed'
  | 'dismissed';

/** What one scan of the live site since the merge of a fix says about the finding. */
export interface SecurityFixScan {
  at: number;
  /** `unknown`: what it said was not kept. */
  result: 'found' | 'not_found' | 'rule_skipped' | 'failed' | 'unknown';
  /** The version visitors got. Null when it changed during the scan or is not known. */
  commit: string | null;
  deploymentId: string | null;
  /** Whether that version has the fix. Null: not known. */
  hasFix: boolean | null;
}

/** Only on findings of a project with the self-running option on. */
export interface SecurityFindingTracking {
  state: SecurityFindingState;
  /** What the scans alone say. Can be `fixed` while nobody knows whether the fix worked. */
  scanStatus: 'open' | 'fixed' | 'dismissed';
  /** Whether the merged fix is live. Null: not known, or no fix is waited for. */
  fixLive: boolean | null;
  /** Why it is in this state, in full sentences, or null when the state says it all. */
  text: string | null;
  /** Newest first. */
  scans: SecurityFixScan[];
}

export function findingTracking(finding: any): SecurityFindingTracking | null {
  const tracking = finding?.tracking;
  return tracking && typeof tracking.state === 'string' ? tracking : null;
}

const FINDING_STATUS_LABELS: Record<string, string> = {
  open: 'Open',
  fixed: 'Fixed',
  dismissed: 'Dismissed',
};

/** The status of a finding as the lists show it. */
export function findingStatusLabel(finding: any): string {
  const tracking = findingTracking(finding);
  if (tracking?.state === 'fix_in_progress') return 'Open, fix in progress';
  if (tracking?.state === 'fix_unverified') {
    return tracking.fixLive
      ? 'Fix live, not confirmed by a scan'
      : 'Fix merged, not confirmed by a scan';
  }
  return FINDING_STATUS_LABELS[finding?.status] ?? 'Open';
}

/** Why the finding is in its state, where no automatic fix says it already. */
export const findingStateNote = (finding: any): string | null =>
  automaticFixOf(finding) ? null : (findingTracking(finding)?.text ?? null);

export const FIX_SCANS_LABEL = 'Scans since the fix was merged:';

const FIX_SCAN_RESULTS: Record<SecurityFixScan['result'], string> = {
  found: 'found it',
  not_found: 'did not find it',
  rule_skipped: 'could not run this check',
  failed: 'failed',
  unknown: 'its answer was not kept',
};

/** What each scan since the merge saw, and of which version. Newest first. */
export const fixScanLines = (finding: any): Array<{ at: number; text: string }> =>
  (findingTracking(finding)?.scans ?? []).map(({ at, result, commit, deploymentId, hasFix }) => {
    const deployment = deploymentId ? ` (deployment ${deploymentId.slice(0, 8)})` : '';
    const version = commit
      ? `commit ${commit.slice(0, 7)}${deployment}`
      : 'a version that is not known';
    const fix = hasFix === null ? '' : hasFix ? ', with the fix' : ', without the fix';
    return { at, text: `Scan of ${version}${fix}: ${FIX_SCAN_RESULTS[result]}` };
  });

/**
 * Whether the Auto-fix settings decide anything. Agent Hub starts the fixes of a
 * self-running project itself, one session per finding.
 */
export const hasAutofixSettings = (project: any): boolean => project?.autonomy?.enabled !== true;

export const AUTOMATIC_FIX_LABEL = 'Automatic fix:';

/** The automatic fix of a finding, or null where the server reports none. */
export function automaticFixOf(finding: any): SecurityAutomaticFix | null {
  const fix = finding?.automaticFix;
  return fix && typeof fix.text === 'string' ? (fix as SecurityAutomaticFix) : null;
}

/** Where a finding without a file is: the page of a Live site finding, or null. */
export const findingPage = (finding: any): string | null =>
  findingCategory(finding) === 'live_site' && typeof finding?.resource === 'string'
    ? finding.resource
    : null;

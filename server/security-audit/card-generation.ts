/**
 * Turn newly-discovered vulnerable dependencies into a
 * single kanban card so the operator (or autonomous dispatch) can action
 * the bumps.
 *
 * "(or kanban cards)" in the acceptance criteria: rather than auto-opening a
 * PR with a lockfile bump (a heavier, riskier follow-up), the first cut
 * surfaces findings as a board card. One card per scan summarises every
 * *new* open finding, titled with the severity breakdown and bodied with a
 * per-package checklist including the suggested fixed version.
 *
 * Idempotency lives upstream: the store only returns findings persisted as
 * `open` for the first time this scan, so a re-scan with no new vulns calls
 * this with an empty list and no card is created.
 */

import { v4 as uuidv4 } from 'uuid';
import type { BroadcastFn, KanbanCardRow, KanbanColumnRow, Stmts } from '../types.js';
import { getOrCreateBoard } from '../routes/board.js';
import type { SecurityFindingRow } from './findings-store.js';
import type { ScanFinding } from './scan-findings-store.js';
import { SCAN_CATEGORIES, type ScanCategory } from './scan-types.js';
import { severityRank } from './severity.js';
import type { Severity } from './types.js';

export interface SecurityCardDeps {
  stmts: Stmts;
  broadcast: BroadcastFn;
}

const SEVERITY_ORDER: Severity[] = ['critical', 'high', 'medium', 'low', 'unknown'];

/** Map worst severity in the batch to a card priority. */
function priorityForSeverity(worst: Severity): 'high' | 'medium' | 'low' {
  if (worst === 'critical' || worst === 'high') return 'high';
  if (worst === 'medium') return 'medium';
  return 'low';
}

/** Prefer a "To Do" column so the card is actionable, not mid-flight. */
function resolveTodoColumnId(columns: KanbanColumnRow[]): string {
  const todo = columns.find((c) => c.name.toLowerCase() === 'to do');
  if (todo) return todo.id;
  const sorted = [...columns].sort((a, b) => a.position - b.position);
  if (!sorted[0]) throw new Error('Board has no columns');
  return sorted[0].id;
}

export function buildSecurityCardContent(findings: SecurityFindingRow[]): {
  title: string;
  description: string;
  priority: 'high' | 'medium' | 'low';
} {
  const counts = new Map<Severity, number>();
  let worst: Severity = 'unknown';
  for (const f of findings) {
    counts.set(f.severity, (counts.get(f.severity) ?? 0) + 1);
    if (severityRank(f.severity) > severityRank(worst)) worst = f.severity;
  }
  const breakdown = SEVERITY_ORDER.filter((s) => counts.get(s))
    .map((s) => `${counts.get(s)} ${s}`)
    .join(', ');

  const noun = findings.length === 1 ? 'vulnerable dependency' : 'vulnerable dependencies';
  const title = `[security] ${findings.length} ${noun}${breakdown ? ` (${breakdown})` : ''}`;

  const lines: string[] = [
    '## Vulnerable dependencies detected',
    '',
    'Automated dependency audit found the following advisories. Bump each package to its fixed version (or dismiss the finding if not applicable).',
    '',
  ];
  const sorted = [...findings].sort(
    (a, b) =>
      severityRank(b.severity) - severityRank(a.severity) ||
      a.package_name.localeCompare(b.package_name),
  );
  for (const f of sorted) {
    const fix = f.fixed_version ? ` → bump to \`${f.fixed_version}\`` : ' (no fix published)';
    const ref = f.advisory_url ? ` ([${f.advisory_id}](${f.advisory_url}))` : ` (${f.advisory_id})`;
    const where = f.manifest_path ? ` in \`${f.manifest_path}\`` : '';
    lines.push(
      `- [ ] **${f.severity.toUpperCase()}** \`${f.package_name}@${f.package_version}\`${fix}${where} — ${f.summary}${ref}`,
    );
  }

  return { title, description: lines.join('\n'), priority: priorityForSeverity(worst) };
}

export interface GenerateSecurityCardResult {
  card: KanbanCardRow | null;
  created: boolean;
}

/**
 * Create one kanban card summarising `newFindings`. No-op (returns
 * `{card: null, created: false}`) when there are no new findings.
 */
export function generateSecurityCard(
  deps: SecurityCardDeps,
  args: { projectId: string; newFindings: SecurityFindingRow[]; createdBy?: string | null },
): GenerateSecurityCardResult {
  if (args.newFindings.length === 0) return { card: null, created: false };

  const { board, columns } = getOrCreateBoard(deps.stmts, args.projectId);
  const columnId = resolveTodoColumnId(columns);
  const existingCards = deps.stmts.getKanbanCardsByColumn.all(columnId) as KanbanCardRow[];
  const position =
    existingCards.length > 0 ? Math.max(...existingCards.map((c) => c.position)) + 1 : 0;

  const { title, description, priority } = buildSecurityCardContent(args.newFindings);
  const id = uuidv4();

  deps.stmts.createKanbanCard.run(
    id,
    columnId,
    board.id,
    title,
    description,
    priority,
    null, // assignee
    'security,dependencies', // labels
    null, // session_id
    null, // github_issue_url
    args.createdBy ?? null,
    null, // assign_model
    position,
  );

  const card = deps.stmts.getKanbanCard.get(id) as KanbanCardRow;
  deps.broadcast({ type: 'kanban_update', projectId: args.projectId });
  return { card, created: true };
}

const CATEGORY_HEADINGS: Record<ScanCategory, string> = {
  live_site: 'Live site',
  secret: 'Secrets',
  code: 'Code',
  iac: 'Infrastructure as code and config',
  cloud: 'Cloud (AWS)',
};

/** Card wording of an AI triage verdict. The verdict never hides a finding. */
const TRIAGE_VERDICT_LABELS: Record<string, string> = {
  likely_real: 'likely real',
  likely_false_positive: 'likely false positive',
  needs_review: 'needs review',
};

/** Severities a scan finding needs to put it on a card. */
const CARD_SEVERITIES: ReadonlySet<Severity> = new Set<Severity>(['critical', 'high']);

/** Web route of a project's Security page. */
export function securityPagePath(projectId: string): string {
  return `/#/security/${encodeURIComponent(projectId)}`;
}

/** Keep a finding's text on one markdown line. */
function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function findingLocation(f: ScanFinding): string {
  if (f.file_path) return f.line !== null ? `${f.file_path}:${f.line}` : f.file_path;
  return f.resource ?? '';
}

/** One dependency finding as a card line, same wording as the dependency card. */
function dependencyLine(f: SecurityFindingRow): string {
  const fix = f.fixed_version ? ` → bump to \`${f.fixed_version}\`` : ' (no fix published)';
  const where = f.manifest_path ? ` in \`${f.manifest_path}\`` : '';
  return `- [ ] **${f.severity.toUpperCase()}** \`${f.package_name}@${f.package_version}\`${fix}${where} (${f.advisory_id})`;
}

/**
 * Card body for the new or reopened findings of one full scan, one section
 * per category: dependencies first, then secret / code / IaC / cloud.
 * Snippets are left out on purpose: even the masked secret prefix belongs on
 * the Security page, not on a board card.
 */
export function buildScanFindingsCardContent(
  projectId: string,
  findings: ScanFinding[],
  dependencyFindings: SecurityFindingRow[] = [],
): { title: string; description: string; priority: 'high' | 'medium' | 'low' } {
  const counts = new Map<Severity, number>();
  let worst: Severity = 'unknown';
  for (const f of [...dependencyFindings, ...findings]) {
    counts.set(f.severity, (counts.get(f.severity) ?? 0) + 1);
    if (severityRank(f.severity) > severityRank(worst)) worst = f.severity;
  }
  const breakdown = SEVERITY_ORDER.filter((s) => counts.get(s))
    .map((s) => `${counts.get(s)} ${s}`)
    .join(', ');
  const total = findings.length + dependencyFindings.length;
  const noun = total === 1 ? 'security scan finding' : 'security scan findings';
  const title = `[security] ${total} ${noun}${breakdown ? ` (${breakdown})` : ''}`;

  const lines: string[] = [
    '## New security scan findings',
    '',
    `The security scan found new or reopened findings. Review them on the [Security page](${securityPagePath(projectId)}), fix them, or dismiss false positives there.`,
  ];
  if (dependencyFindings.length > 0) {
    lines.push('', '### Dependencies', '');
    const sorted = [...dependencyFindings].sort(
      (a, b) =>
        severityRank(b.severity) - severityRank(a.severity) ||
        a.package_name.localeCompare(b.package_name),
    );
    for (const f of sorted) lines.push(dependencyLine(f));
  }
  for (const category of SCAN_CATEGORIES) {
    const inCategory = findings
      .filter((f) => f.category === category)
      .sort(
        (a, b) =>
          severityRank(b.severity) - severityRank(a.severity) ||
          findingLocation(a).localeCompare(findingLocation(b)),
      );
    if (inCategory.length === 0) continue;
    lines.push('', `### ${CATEGORY_HEADINGS[category]}`, '');
    for (const f of inCategory) {
      const where = findingLocation(f);
      const verdict = f.triage ? TRIAGE_VERDICT_LABELS[f.triage.verdict] : undefined;
      lines.push(
        `- [ ] **${f.severity.toUpperCase()}** ${oneLine(f.title)}${where ? ` in \`${oneLine(where)}\`` : ''} (${f.scanner} \`${oneLine(f.rule_id)}\`)${verdict ? ` · AI triage (advisory): ${verdict}` : ''}`,
      );
    }
  }
  return { title, description: lines.join('\n'), priority: priorityForSeverity(worst) };
}

/**
 * Create the one kanban card of a full scan: every new or reopened dependency
 * finding (the rule dependency scans have always used) plus the high and
 * critical ones among the new or reopened scanner `findings`. No card when
 * there is neither.
 */
export function generateScanFindingsCard(
  deps: SecurityCardDeps,
  args: {
    projectId: string;
    findings: ScanFinding[];
    dependencyFindings?: SecurityFindingRow[];
    createdBy?: string | null;
  },
): GenerateSecurityCardResult {
  const cardWorthy = args.findings.filter((f) => CARD_SEVERITIES.has(f.severity));
  const dependencyFindings = args.dependencyFindings ?? [];
  if (cardWorthy.length === 0 && dependencyFindings.length === 0) {
    return { card: null, created: false };
  }

  const { board, columns } = getOrCreateBoard(deps.stmts, args.projectId);
  const columnId = resolveTodoColumnId(columns);
  const existingCards = deps.stmts.getKanbanCardsByColumn.all(columnId) as KanbanCardRow[];
  const position =
    existingCards.length > 0 ? Math.max(...existingCards.map((c) => c.position)) + 1 : 0;

  const { title, description, priority } = buildScanFindingsCardContent(
    args.projectId,
    cardWorthy,
    dependencyFindings,
  );
  const id = uuidv4();
  const labels = [
    'security',
    ...(dependencyFindings.length > 0 ? ['dependencies'] : []),
    ...SCAN_CATEGORIES.filter((c) => cardWorthy.some((f) => f.category === c)),
  ].join(',');
  deps.stmts.createKanbanCard.run(
    id,
    columnId,
    board.id,
    title,
    description,
    priority,
    null, // assignee
    labels,
    null, // session_id
    null, // github_issue_url
    args.createdBy ?? null,
    null, // assign_model
    position,
  );

  const card = deps.stmts.getKanbanCard.get(id) as KanbanCardRow;
  deps.broadcast({ type: 'kanban_update', projectId: args.projectId });
  return { card, created: true };
}

/**
 * Security findings: what is open and for how long, and what was fixed in the period. Also
 * what was merged in it without a review or check of the merged commit.
 */
import { registerReportSection, reportList } from '../operations-report-registry.js';
import { mergedChangeEvidence } from '../security-evidence-changes.js';
import {
  fixedFindings,
  openFindings,
  unverifiedText,
  type TrackedFinding,
} from '../security-findings.js';
import { countText, durationText, type ReportItem } from '../../shared/utils/operationsReport.js';

const LEVELS = [
  ['critical', 'Critical'],
  ['high', 'High'],
  ['medium', 'Medium'],
  ['low', 'Low'],
  ['unknown', 'Severity unknown'],
] as const;

registerReportSection({
  key: 'security',
  title: 'Security findings',
  order: 55,
  read({ project, from, to, now }) {
    const open = openFindings(project);
    const fixed = fixedFindings(project, from, to).map((f) => f.work);
    const unchecked = mergedChangeEvidence(project.id, from, to).filter((c) => !c.checked);
    const route = `#/security/${encodeURIComponent(project.id)}`;
    const ofLevel = (level: string) => open.filter((f) => f.work.severity === level);
    const openItem = ({ work: f, state }: TrackedFinding): ReportItem => ({
      title: f.title,
      detail: `Open for ${durationText(now - f.opened_at)}.${state === 'fix_unverified' ? ` ${unverifiedText(f)}` : ''}`,
      at: new Date(f.opened_at).toISOString(),
      route,
    });
    const unverified = open.filter((f) => f.state === 'fix_unverified');
    const urgent = ofLevel('critical').length + ofLevel('high').length;
    return {
      facts: [
        `Security findings open when this report was made: ${open.length}, of which ${urgent} are critical or high. Fixed in this period: ${fixed.length}.`,
        ...(unverified.length > 0
          ? [
              `Open findings with a merged fix that no scan has confirmed: ${unverified.length}. They are neither repaired nor work for the next epic.`,
            ]
          : []),
        ...(unchecked.length > 0
          ? [
              `Changes merged in this period with no review, tests or QA recorded for the merged commit: ${unchecked.length}.`,
            ]
          : []),
      ],
      ...(urgent > 0 && { headline: countText(urgent, 'critical or high security finding') }),
      figures: [
        ...LEVELS.filter(([level]) => level !== 'unknown' || ofLevel(level).length > 0).map(
          ([level, label]) => ({
            ...{ key: `open_${level}`, label: `Open, ${label.toLowerCase()}` },
            ...{ value: ofLevel(level).length, unit: 'count' as const },
          }),
        ),
        { key: 'fixed', label: 'Fixed in this period', value: fixed.length, unit: 'count' },
        {
          ...{ key: 'unchecked_changes', label: 'Merged, no checks recorded' },
          ...{ value: unchecked.length, unit: 'count' },
        },
      ],
      lists: [
        ...LEVELS.flatMap(([level, label]) =>
          reportList(`Open: ${label.toLowerCase()}`, ofLevel(level).map(openItem)),
        ),
        ...reportList(
          'Fixed',
          fixed.map((f) => ({
            title: f.title,
            detail: `${f.severity.charAt(0).toUpperCase()}${f.severity.slice(1)}. It was open for ${durationText(f.closed_at! - f.opened_at)}.`,
            at: new Date(f.closed_at!).toISOString(),
          })),
        ),
        ...reportList(
          'Merged, no checks recorded',
          unchecked.map((c) => ({
            title: `#${c.number} ${c.title}`,
            detail: `${c.details.join('. ')}.`,
            at: new Date(c.mergedAt).toISOString(),
            route: `#/pulls/${encodeURIComponent(project.id)}?pr=${c.number}`,
          })),
        ),
      ],
      notes: open.length === 0 ? ['No security finding is open.'] : [],
      waiting: open
        .filter(({ work: f }) => !f.agent_fixes && ['critical', 'high'].includes(f.severity))
        .map((f) => ({ ...openItem(f), detail: 'No change of the repository repairs this.' })),
    };
  },
});

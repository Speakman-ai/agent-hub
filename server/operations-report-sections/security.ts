/** Security findings: what is open and for how long, and what was fixed in the period. */
import { registerReportSection, reportList } from '../operations-report-registry.js';
import { fixedFindingWork, openFindingWork, type FindingWork } from '../security-findings.js';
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
    const open = openFindingWork(project.id);
    const fixed = fixedFindingWork(project.id, from, to);
    const route = `#/security/${encodeURIComponent(project.id)}`;
    const ofLevel = (level: string) => open.filter((f) => f.severity === level);
    const openItem = (f: FindingWork): ReportItem => ({
      title: f.title,
      detail: `Open for ${durationText(now - f.opened_at)}.`,
      at: new Date(f.opened_at).toISOString(),
      route,
    });
    const urgent = ofLevel('critical').length + ofLevel('high').length;
    return {
      facts: [
        `Security findings open when this report was made: ${open.length}, of which ${urgent} are critical or high. Fixed in this period: ${fixed.length}.`,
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
      ],
      notes: open.length === 0 ? ['No security finding is open.'] : [],
      waiting: open
        .filter((f) => !f.agent_fixes && ['critical', 'high'].includes(f.severity))
        .map((f) => ({ ...openItem(f), detail: 'No change of the repository repairs this.' })),
    };
  },
});

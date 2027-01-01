/**
 * Puts the registered sections together into the content of one report. A section that
 * throws is shown as unavailable, and what it could have said is waiting is named.
 */
import { SECRET_FORMATS } from './logs/log-redaction.js';
import {
  reportSections,
  type ReportContext,
  type ReportSectionContent,
} from './operations-report-registry.js';
import './operations-report-sections/launch.js';
import './operations-report-sections/setups.js';
import './operations-report-sections/shipped.js';
import './operations-report-sections/deploys.js';
import './operations-report-sections/costs.js';
import './operations-report-sections/signals.js';
import './operations-report-sections/approvals.js';
import './operations-report-sections/epics.js';
import './operations-report-sections/pauses.js';
import './operations-report-sections/restore-drills.js';
import './operations-report-sections/app-email.js';
import './product-owner-report.js';
import { waitingFact, type ReportFact } from './operations-report-summary.js';
import { getUserByUsername } from './users-store.js';
import { REPORTS_COPY, type ReportContent } from '../shared/utils/operationsReport.js';

const EMAIL_ADDRESS = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;

/** Titles are typed by people and agents, so an address or a key can be in one. */
const cleanText = (text: string): string =>
  SECRET_FORMATS.reduce((t, format) => t.replace(format, '[removed]'), text).replace(
    EMAIL_ADDRESS,
    // People of this Hub are known by theirs.
    (address) => (getUserByUsername(address) ? address : '[address]'),
  );

function clean<T>(value: T, key = ''): T {
  if (typeof value === 'string') return (key === 'route' ? value : cleanText(value)) as T;
  if (Array.isArray(value)) return value.map((v) => clean(v)) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clean(v, k)])) as T;
  }
  return value;
}

export interface BuiltReport {
  headline: string;
  content: ReportContent;
  facts: ReportFact[];
}

export async function buildReport(ctx: ReportContext): Promise<BuiltReport> {
  const headline: string[] = [];
  const facts: ReportFact[] = [];
  const content: ReportContent = { waiting: [], waitingUnknown: [], sections: [] };
  for (const { key, title, read } of reportSections()) {
    let section: ReportSectionContent | null;
    try {
      section = clean(await read(ctx));
    } catch (err) {
      console.error(`[operations-report] ${key} of ${ctx.project.id} could not be read:`, err);
      content.waitingUnknown.push(title);
      content.sections.push({
        ...{ key, title, figures: [], lists: [], notes: [] },
        unavailable: REPORTS_COPY.unavailable,
      });
      continue;
    }
    if (!section) continue;
    if (section.headline) headline.push(section.headline);
    (section.facts ?? []).forEach((text, i) => facts.push({ id: `${key}_${i + 1}`, text }));
    content.waiting.push(...(section.waiting ?? []));
    const { figures = [], lists = [], notes = [] } = section;
    if (figures.length + lists.length + notes.length === 0) continue;
    content.sections.push({ key, title, figures, lists, notes, unavailable: null });
  }
  return { headline: headline.join(' · '), content, facts: [waitingFact(content), ...facts] };
}

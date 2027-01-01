/**
 * The sections of the operations report. Each is registered by the module that owns the
 * data; `operations-report.ts` puts whatever is registered in the report, and the pages
 * and the email show it without knowing the section.
 *
 * To add one, call {@link registerReportSection} at the top level of a module and import
 * that module in `operations-report-content.ts`. A key that is taken throws.
 *
 * `read` reports what the Hub has stored, calls no outside service and starts nothing.
 * It runs with the project's organization pinned, so `getDb()` and `getActiveOrgId()`
 * answer for that one, also after an await. Never put a secret, a customer's personal
 * data or raw log output in a section: only counts and the names of the Hub's own objects.
 */
import type { Project } from './types.js';
import type { ReportFigure, ReportItem, ReportList } from '../shared/utils/operationsReport.js';

export interface ReportContext {
  project: Project;
  orgId: string;
  /** Epoch ms at midnight UTC. Count what happened from `from` on and before `to`. */
  from: number;
  to: number;
  /** When the report is made: what is still open counts as it is then. */
  now: number;
}

export interface ReportSectionContent {
  /** The main figure, for the list of reports: "5 cards shipped". */
  headline?: string;
  figures?: ReportFigure[];
  lists?: ReportList[];
  /** Full sentences, also that there was nothing. */
  notes?: string[];
  /**
   * What the summary at the top may say about this section, as full sentences made from
   * the figures above. A model picks some of them and writes none, so each has to be
   * true and clear on its own. What waits for the person needs none here.
   */
  facts?: string[];
  /** What only a person can do. It is shown first in the report, not in the section. */
  waiting?: ReportItem[];
}

export interface ReportSectionSource {
  /** snake_case and stable. */
  key: string;
  title: string;
  /** Sections are shown from low to high. */
  order: number;
  /** Null: the project has nothing of this kind, so the section is left out. */
  read: (ctx: ReportContext) => ReportSectionContent | null | Promise<ReportSectionContent | null>;
}

const sections = new Map<string, ReportSectionSource>();

/** Returns a function that removes the section again. */
export function registerReportSection(section: ReportSectionSource): () => void {
  if (!/^[a-z][a-z0-9_]*$/.test(section.key)) {
    throw new Error(`report section key "${section.key}" is not snake_case`);
  }
  if (sections.has(section.key)) {
    throw new Error(`report section "${section.key}" is registered already`);
  }
  sections.set(section.key, section);
  return () => {
    if (sections.get(section.key) === section) sections.delete(section.key);
  };
}

export const reportSections = (): ReportSectionSource[] =>
  [...sections.values()].sort((a, b) => a.order - b.order);

/** Items a list holds. The rest is counted in `more`, never dropped silently. */
export const REPORT_LIST_MAX = 25;

/** A list of the report, or none at all without items. */
export const reportList = (title: string, items: ReportItem[]): ReportList[] =>
  items.length === 0
    ? []
    : [
        {
          title,
          items: items.slice(0, REPORT_LIST_MAX),
          more: Math.max(0, items.length - REPORT_LIST_MAX),
        },
      ];

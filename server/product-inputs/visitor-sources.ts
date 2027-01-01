/** Which sources brought visits and sign-ups. */
import { registerProductInput } from '../product-owner-input-registry.js';
import { projectAcquisition } from '../project-acquisition.js';
import {
  DEFAULT_SOURCE_PERIOD,
  conversionText,
  signUpsText,
  sourceName,
  sourcePeriod,
  unmeasuredText,
  type ProjectAcquisitionWire,
  type SourceFigures,
  type SourceTotals,
} from '../../shared/utils/projectAcquisition.js';
import { countText } from '../../shared/utils/operationsReport.js';

const MAX_SOURCES = 12;

const figures = (f: SourceTotals): string =>
  f.signUps === null
    ? `${countText(f.visits, 'visit')}, sign-ups unknown`
    : `${countText(f.visits, 'visit')}, ${countText(Number(signUpsText(f.signUps)), 'sign-up')} (${conversionText(f)})`;

/** The names come from what visitors' browsers sent, so they are quoted. */
const named = (s: SourceFigures): string =>
  s.name ? `${s.kind === 'campaign' ? 'campaign ' : ''}\`${s.name}\`` : sourceName(s).toLowerCase();

registerProductInput<ProjectAcquisitionWire | null>({
  key: 'visitor_sources',
  title: 'Where visitors and sign-ups come from',
  order: 65,
  read: ({ project, now }) => projectAcquisition(project, sourcePeriod(DEFAULT_SOURCE_PERIOD, now)),
  render: (read) => {
    if (!read) return '';
    if (!read.countedUntil) return 'No visit was counted yet, so nothing is known about sources.';
    const { sources, totals, from, to } = read;
    const unknown = read.signUpPage.problem ?? unmeasuredText(read);
    return [
      `Visits of the live app from ${from} to ${to} (the last ${DEFAULT_SOURCE_PERIOD} days). Visits are not people, and a sign-up is a visit that reached the sign-up page.`,
      '',
      `- all sources: ${figures(totals)}`,
      ...sources.slice(0, MAX_SOURCES).map((s) => `- ${named(s)}: ${figures(s)}`),
      ...(sources.length > MAX_SOURCES
        ? [`- ${sources.length - MAX_SOURCES} more sources with fewer visits`]
        : []),
      ...(unknown ? [`- sign-ups: ${unknown}`] : []),
    ].join('\n');
  },
});

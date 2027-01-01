/** Which sources brought visits and sign-ups. */
import { registerReportSection, reportList } from '../operations-report-registry.js';
import { projectAcquisition } from '../project-acquisition.js';
import {
  conversionOf,
  conversionText,
  sourceName,
  unmeasuredText,
  type SourceFigures,
} from '../../shared/utils/projectAcquisition.js';
import { countText } from '../../shared/utils/operationsReport.js';

const DAY_MS = 86_400_000;
const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

const detail = (s: SourceFigures): string =>
  s.signUps === null
    ? `${countText(s.visits, 'visit')}, sign-ups unknown`
    : `${countText(s.visits, 'visit')}, ${countText(s.signUps, 'sign-up')}, conversion ${conversionText(s)}`;

registerReportSection({
  key: 'visitor_sources',
  title: 'Where visitors and sign-ups come from',
  order: 95,
  read({ project, orgId, from, to }) {
    const read = projectAcquisition(
      project,
      { from: utcDay(from), to: utcDay(to - DAY_MS) },
      orgId,
    );
    if (!read?.countedUntil) return null;
    const { visits, signUps } = read.totals;
    const conversion = conversionOf(read.totals);
    const first = read.sources[0];
    const unknown = read.signUpPage.problem ?? unmeasuredText(read);
    return {
      facts: [
        `The app had ${countText(visits, 'visit')}${signUps === null ? '' : ` and ${countText(signUps, 'sign-up')}`}.`,
        ...(first ? [`Most visits came from: ${sourceName(first)} (${first.visits}).`] : []),
      ],
      figures: [
        { key: 'visits', label: 'Visits', value: visits, unit: 'count', note: 'Not people' },
        ...(signUps === null
          ? []
          : [
              {
                ...{ key: 'sign_ups', label: 'Sign-ups', value: signUps, unit: 'count' as const },
                note: 'Visits that reached the sign-up page',
              },
            ]),
        ...(conversion === null
          ? []
          : [
              {
                ...{ key: 'conversion', label: 'Conversion', value: conversion },
                unit: 'percent' as const,
              },
            ]),
      ],
      lists: reportList(
        'By source',
        read.sources.map((s) => ({ title: sourceName(s), detail: detail(s) })),
      ),
      notes: unknown ? [`Sign-ups are unknown. ${unknown}`] : [],
    };
  },
});

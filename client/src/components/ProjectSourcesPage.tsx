import type { ReactNode } from 'react';
import { Globe } from 'lucide-react';
import {
  SOURCES_COPY,
  SOURCE_PERIODS,
  conversionText,
  countedUntilText,
  landingPageName,
  signUpPageText,
  signUpsText,
  sourceHint,
  sourceName,
  type SourceFigures,
  type SourceTotals,
} from '@shared/utils/projectAcquisition';
import { AUTONOMY_REFRESH_MS } from '@shared/hooks/useProjectAutonomy';
import { useProjectAcquisition } from '@shared/hooks/useProjectAcquisition';
import { useVisibleIntervalRefresh } from '../hooks/useVisibleIntervalRefresh';
import { api } from '../utils/api';

function Section({
  title,
  testId,
  children,
}: {
  title: string;
  testId: string;
  children: ReactNode;
}) {
  return (
    <section
      className="space-y-3 rounded-xl border border-gray-800 bg-gray-900/40 p-4"
      data-testid={testId}
    >
      <h3 className="text-sm font-medium text-gray-200">{title}</h3>
      {children}
    </section>
  );
}

function Figures({ of }: { of: SourceTotals }) {
  return (
    <>
      <td className="py-1.5 pl-3 text-right align-top">{of.visits}</td>
      <td className="py-1.5 pl-3 text-right align-top">{signUpsText(of.signUps)}</td>
      <td className="py-1.5 pl-3 text-right align-top">{conversionText(of)}</td>
    </>
  );
}

function SourceTable({ sources, totals }: { sources: SourceFigures[]; totals: SourceTotals }) {
  return (
    <table className="w-full table-fixed text-left text-sm">
      <thead className="text-xs text-gray-500">
        <tr>
          <th className="py-1 font-normal">{SOURCES_COPY.source}</th>
          <th className="w-14 sm:w-24 py-1 pl-3 text-right font-normal">{SOURCES_COPY.visits}</th>
          <th className="w-[4.75rem] sm:w-24 py-1 pl-3 text-right font-normal">
            {SOURCES_COPY.signUps}
          </th>
          <th className="w-[5.75rem] sm:w-28 py-1 pl-3 text-right font-normal">
            {SOURCES_COPY.conversion}
          </th>
        </tr>
      </thead>
      <tbody className="tabular-nums text-gray-200">
        {sources.map((source) => (
          <tr key={source.key} data-testid="sources-row">
            <th className="break-words py-1.5 font-normal [overflow-wrap:anywhere]" scope="row">
              {sourceName(source)}
              <span className="block text-xs text-gray-500">{sourceHint(source)}</span>
            </th>
            <Figures of={source} />
          </tr>
        ))}
        <tr className="border-t border-gray-800 font-semibold" data-testid="sources-total">
          <th className="py-1.5" scope="row">
            {SOURCES_COPY.total}
          </th>
          <Figures of={totals} />
        </tr>
      </tbody>
    </table>
  );
}

/** Where visitors of an app come from. Nothing for a project without the self-running option. */
export default function ProjectSourcesPage({
  project,
  revision,
}: {
  project: { id: string; name?: string; autonomy?: unknown };
  /** The project list. A new one means something changed on the server. */
  revision?: unknown;
}) {
  const { period, setPeriod, sources, failed, reload } = useProjectAcquisition(
    api.getProjectAcquisition,
    project,
    revision,
  );
  useVisibleIntervalRefresh(reload, AUTONOMY_REFRESH_MS, { enabled: !!project.autonomy });
  if (!project.autonomy) return null;

  return (
    <div className="mx-auto max-w-5xl space-y-4" data-testid="project-sources-page">
      <div className="flex flex-wrap items-center gap-2">
        <Globe className="text-sky-400" size={20} />
        <h2 className="min-w-0 flex-1 basis-56 text-xl font-semibold text-gray-100">
          {project.name} · {SOURCES_COPY.title}
        </h2>
        <div className="flex gap-1" role="group" aria-label="Period">
          {SOURCE_PERIODS.map((days) => (
            <button
              key={days}
              type="button"
              aria-pressed={days === period}
              onClick={() => setPeriod(days)}
              className={`rounded-lg px-3 py-1.5 text-xs ${
                days === period
                  ? 'bg-sky-600 text-white'
                  : 'bg-gray-800 text-gray-300 hover:bg-gray-700'
              }`}
            >
              {days} days
            </button>
          ))}
        </div>
      </div>
      {failed && (
        <p className="text-sm text-red-400" role="alert" data-testid="sources-failed">
          {SOURCES_COPY.failed}{' '}
          <button type="button" className="underline" onClick={() => void reload()}>
            Try again
          </button>
        </p>
      )}
      {!sources && !failed && <p className="text-sm text-gray-500">Loading…</p>}
      {sources && (
        <>
          <Section
            title={`${SOURCES_COPY.period}, ${sources.from} to ${sources.to}`}
            testId="sources-period"
          >
            {sources.sources.length === 0 ? (
              <p className="text-sm text-gray-400">{SOURCES_COPY.none}</p>
            ) : (
              <SourceTable sources={sources.sources} totals={sources.totals} />
            )}
            <p className="text-xs text-gray-500" data-testid="sources-status">
              {countedUntilText(sources)} {signUpPageText(sources)}
            </p>
          </Section>

          {sources.days.length > 0 && (
            <Section title={SOURCES_COPY.perDay} testId="sources-days">
              <p className="text-xs text-gray-500">{SOURCES_COPY.daysHint}</p>
              {sources.days.map((day) => (
                <div key={day.day} data-testid={`sources-day-${day.day}`}>
                  <h4 className="text-sm font-medium text-gray-300">{day.day}</h4>
                  <SourceTable sources={day.sources} totals={day} />
                </div>
              ))}
            </Section>
          )}

          {sources.landingPages.length > 0 && (
            <Section title={SOURCES_COPY.landingPages} testId="sources-landing">
              <p className="text-xs text-gray-500">{SOURCES_COPY.landingHint}</p>
              <ul className="space-y-1 text-sm text-gray-200">
                {sources.landingPages.map(({ page, visits }) => (
                  <li key={page} className="flex justify-between gap-3">
                    <span className="min-w-0 [overflow-wrap:anywhere]">
                      {landingPageName(page)}
                    </span>
                    <span className="shrink-0 tabular-nums">{visits}</span>
                  </li>
                ))}
              </ul>
            </Section>
          )}

          <Section title={SOURCES_COPY.aboutTitle} testId="sources-about">
            <ul className="list-disc space-y-1 pl-4 text-xs text-gray-400">
              {SOURCES_COPY.about.map((text) => (
                <li key={text}>{text}</li>
              ))}
            </ul>
          </Section>
        </>
      )}
    </div>
  );
}

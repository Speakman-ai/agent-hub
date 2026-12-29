import { Film } from 'lucide-react';
import type { ReactNode } from 'react';
import { useQaReport, type QaHistoryMatch } from '@shared/hooks/useQaHistory';
import {
  QA_REPORT_DEFINITIONS,
  QA_REPORT_PERIODS,
  QA_REPORT_REASON_LABELS,
  QA_REPORT_TEXT as TEXT,
  isEmptyQaReport,
  qaReportAdvice,
  qaReportDetails,
  qaReportNumbers,
  qaReportOutageText,
  type QaReport as Report,
  type QaReportCatch,
  type QaReportGroup,
} from '@shared/utils/qaReport';
import { qaHistorySource } from '../utils/qaHistorySource';
import { formatDateTime } from '../utils/time';

const link = 'text-blue-400 hover:text-blue-300';
const time = (at: number) =>
  formatDateTime(at, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

/** How well Finalize QA works, on top of the QA page. Each number opens its changes in the list. */
export default function QaReport({
  projectId,
  days,
  onDays,
  onMatch,
  onOpenCatch,
}: {
  projectId: string;
  days: number;
  onDays: (days: number) => void;
  onMatch: (match: QaHistoryMatch) => void;
  onOpenCatch: (bug: QaReportCatch) => void;
}) {
  const { report, failed, refresh } = useQaReport(qaHistorySource, projectId, days);
  if (!report && !failed) return null;
  if (report && report.mode === 'off' && isEmptyQaReport(report)) return null;
  return (
    <section
      aria-label={TEXT.title}
      data-testid="qa-report"
      className="flex flex-col gap-3 rounded-lg border border-gray-800 px-3 py-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-medium text-gray-200">{TEXT.title}</h2>
        <select
          value={days}
          onChange={(e) => onDays(Number(e.target.value))}
          aria-label={TEXT.period}
          className="rounded-md border border-gray-700 bg-gray-950 px-2 py-1 text-xs text-gray-100 focus:border-blue-500 focus:outline-none"
        >
          {QA_REPORT_PERIODS.map((value) => (
            <option key={value} value={value}>
              {TEXT.days(value)}
            </option>
          ))}
        </select>
      </div>
      {failed ? (
        <p role="alert" className="text-xs text-red-300">
          {TEXT.loadFailed}{' '}
          <button type="button" className={link} onClick={() => void refresh()}>
            {TEXT.retry}
          </button>
        </p>
      ) : null}
      {report ? (
        <Numbers
          report={report}
          // Those of the report on screen, also while another period loads.
          onGroup={(group) => onMatch({ group, days: report.days })}
          onOpenCatch={onOpenCatch}
        />
      ) : null}
    </section>
  );
}

function Numbers({
  report,
  onGroup,
  onOpenCatch,
}: {
  report: Report;
  onGroup: (group: QaReportGroup) => void;
  onOpenCatch: (bug: QaReportCatch) => void;
}) {
  if (isEmptyQaReport(report)) return <p className="text-xs text-gray-500">{TEXT.empty}</p>;
  const advice = qaReportAdvice(report);
  const more = report.caught - report.catches.length;
  return (
    <>
      {advice ? (
        <p className="text-sm text-gray-200" data-testid="qa-report-advice">
          {advice.text}
        </p>
      ) : null}
      {report.partial ? <p className="text-xs text-gray-500">{TEXT.partial}</p> : null}
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
        {qaReportNumbers(report).map(({ group, label, value, empty }) => (
          <button
            key={group}
            type="button"
            disabled={empty}
            onClick={() => onGroup(group)}
            data-testid={`qa-report-${group}`}
            className="rounded-md border border-gray-800 px-2.5 py-2 text-left enabled:hover:border-gray-600"
          >
            <span className="block text-xs text-gray-400">{label}</span>
            <span className={`block text-sm ${empty ? 'text-gray-400' : 'text-gray-100'}`}>
              {value}
            </span>
          </button>
        ))}
      </div>
      {report.reasons.length > 0 ? (
        <Line label={TEXT.reasons}>
          {report.reasons.map(({ reason, changes }) => (
            <button
              key={reason}
              type="button"
              className={link}
              onClick={() => onGroup(`could_not_test.${reason}`)}
            >
              {QA_REPORT_REASON_LABELS[reason]}: {changes}
            </button>
          ))}
        </Line>
      ) : null}
      {report.outages.map((outage) => (
        <p key={outage.from} className="text-xs text-amber-200" data-testid="qa-report-outage">
          {qaReportOutageText(outage, time)}
        </p>
      ))}
      {report.catches.length > 0 ? (
        <div data-testid="qa-report-catches">
          <h3 className="mb-1 text-xs font-medium text-gray-400">{TEXT.caught}</h3>
          <ul className="divide-y divide-gray-800">
            {report.catches.map((bug) => (
              <li key={`${bug.entryId} ${bug.caseId} ${bug.at}`} className="py-1.5">
                <button
                  type="button"
                  onClick={() => onOpenCatch(bug)}
                  className="block max-w-full break-words text-left text-sm text-gray-100 hover:text-blue-300"
                >
                  {bug.title}
                </button>
                {bug.saw ? <p className="break-words text-xs text-gray-400">{bug.saw}</p> : null}
                <p className="flex flex-wrap items-center gap-x-3 text-xs text-gray-500">
                  <span className="min-w-0 break-words">{bug.change}</span>
                  {bug.videoRunId ? (
                    <button
                      type="button"
                      className={`inline-flex items-center gap-1 ${link}`}
                      onClick={() => onOpenCatch(bug)}
                    >
                      <Film size={12} aria-hidden />
                      {TEXT.watch}
                    </button>
                  ) : null}
                </p>
              </li>
            ))}
          </ul>
          {more > 0 ? (
            <button type="button" className={`text-xs ${link}`} onClick={() => onGroup('caught')}>
              {TEXT.moreCaught(more)}
            </button>
          ) : null}
          {report.caughtUnchecked > 0 ? (
            <p className="mt-1 text-xs text-gray-500">{TEXT.unchecked(report.caughtUnchecked)}</p>
          ) : null}
        </div>
      ) : null}
      <details className="text-xs text-gray-400">
        <summary className="cursor-pointer hover:text-gray-200">{TEXT.details}</summary>
        <div className="mt-2 flex flex-col gap-2">
          {qaReportDetails(report).map(({ group, label, value }) => (
            <Line key={label} label={label}>
              <button type="button" className={link} onClick={() => onGroup(group)}>
                {value}
              </button>
            </Line>
          ))}
          <dl className="space-y-1.5 border-t border-gray-800 pt-2">
            {QA_REPORT_DEFINITIONS.map(({ term, meaning }) => (
              <div key={term}>
                <dt className="font-medium text-gray-300">{term}</dt>
                <dd>{meaning}</dd>
              </div>
            ))}
          </dl>
        </div>
      </details>
    </>
  );
}

function Line({ label, children }: { label: string; children: ReactNode }) {
  return (
    <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
      <span className="text-gray-500">{label}</span>
      {children}
    </p>
  );
}

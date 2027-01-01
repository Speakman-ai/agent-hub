import type { ReactNode } from 'react';
import { CalendarDays } from 'lucide-react';
import {
  REPORTS_COPY,
  REPORT_FREQUENCIES,
  REPORT_FREQUENCY_LABELS,
  WEEKDAYS,
  countText,
  hasReports,
  reportFigureText,
  reportHourLabel,
  reportMoreText,
  reportPeriod,
  reportRoute,
  reportScheduleText,
  reportTime,
  reportWaitingNote,
  reportsView,
  viewRoute,
  type ReportFrequency,
  type ReportItem,
} from '@shared/utils/operationsReport';
import {
  REPORT_SETTLING_REFRESH_MS,
  reportsSourceFrom,
  useOperationsReport,
  useOperationsReports,
} from '@shared/hooks/useOperationsReports';
import { AUTONOMY_REFRESH_MS } from '@shared/hooks/useProjectAutonomy';
import { useVisibleIntervalRefresh } from '../hooks/useVisibleIntervalRefresh';
import { api } from '../utils/api';

const source = reportsSourceFrom(api);
const FIELD =
  'rounded-lg border border-gray-700 bg-gray-900 px-2 py-1.5 text-sm text-gray-200 disabled:opacity-60';

interface ReportsProject {
  id: string;
  name?: string;
  autonomy?: unknown;
}

function Card({ title, testId, children }: { title: string; testId: string; children: ReactNode }) {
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

function Failed({ text, onRetry }: { text: string; onRetry: () => void }) {
  return (
    <p className="text-sm text-red-400" role="alert" data-testid="reports-failed">
      {text}{' '}
      <button type="button" className="underline" onClick={onRetry}>
        Try again
      </button>
    </p>
  );
}

function Items({ items }: { items: ReportItem[] }) {
  return (
    <ul className="space-y-2 text-sm text-gray-200">
      {items.map((item, i) => (
        <li key={i} className="break-words">
          {item.route ? (
            <a href={item.route} className="text-sky-400 hover:underline">
              {item.title}
            </a>
          ) : (
            item.title
          )}
          {item.at && <span className="ml-2 text-xs text-gray-500">{reportTime(item.at)}</span>}
          {item.detail && <span className="block text-xs text-gray-400">{item.detail}</span>}
        </li>
      ))}
    </ul>
  );
}

function Report({
  project,
  reportId,
  revision,
}: {
  project: ReportsProject;
  reportId: string;
  revision: unknown;
}) {
  const { report, settling, failed, reload } = useOperationsReport(
    source,
    project,
    reportId,
    revision,
  );
  useVisibleIntervalRefresh(reload, REPORT_SETTLING_REFRESH_MS, { enabled: settling });
  const back = (
    <a href={viewRoute(reportsView(project.id))} className="text-sm text-sky-400 hover:underline">
      {REPORTS_COPY.back}
    </a>
  );
  if (!report) {
    return (
      <>
        {back}
        {failed ? (
          <Failed text={REPORTS_COPY.reportFailed} onRetry={() => void reload()} />
        ) : (
          <p className="text-sm text-gray-500">Loading…</p>
        )}
      </>
    );
  }
  const { content } = report;
  const waitingNote = reportWaitingNote(content);
  return (
    <>
      {back}
      <div>
        <h3 className="text-lg font-semibold text-gray-100" data-testid="report-period">
          {reportPeriod(report)}
        </h3>
        <p className="text-xs text-gray-500">
          {reportTime(report.createdAt)}. {REPORTS_COPY.asSent}
        </p>
        {report.emailNote && (
          <p className="text-xs text-amber-300" data-testid="report-email-note">
            {report.emailNote}
          </p>
        )}
      </div>
      {report.summary && (
        <p className="text-sm text-gray-200" data-testid="report-summary">
          {report.summary}
        </p>
      )}
      {report.summaryNote && (
        <p className="text-xs text-gray-500" data-testid="report-summary-note">
          {report.summaryNote}
        </p>
      )}
      <Card title={REPORTS_COPY.waiting} testId="report-waiting">
        {content.waiting.length > 0 && <Items items={content.waiting} />}
        {waitingNote && <p className="text-sm text-gray-400">{waitingNote}</p>}
      </Card>
      {content.sections.map((section) => (
        <Card key={section.key} title={section.title} testId={`report-section-${section.key}`}>
          {section.unavailable && <p className="text-sm text-amber-300">{section.unavailable}</p>}
          {section.figures.length > 0 && (
            <dl className="space-y-2">
              {section.figures.map((figure) => (
                <div
                  key={figure.key}
                  className="flex items-baseline justify-between gap-3 text-sm text-gray-200"
                >
                  <dt className="min-w-0 break-words">
                    {figure.label}
                    {figure.note && (
                      <span className="block text-xs text-gray-500">{figure.note}</span>
                    )}
                  </dt>
                  <dd
                    className="shrink-0 tabular-nums"
                    data-testid={`report-figure-${section.key}-${figure.key}`}
                  >
                    {reportFigureText(figure)}
                  </dd>
                </div>
              ))}
            </dl>
          )}
          {section.lists.map((list) => (
            <div key={list.title} className="space-y-1">
              <h4 className="text-xs text-gray-500">{list.title}</h4>
              <Items items={list.items} />
              {list.more > 0 && (
                <p className="text-xs text-gray-500">{reportMoreText(list.more)}</p>
              )}
            </div>
          ))}
          {section.notes.map((note) => (
            <p key={note} className="text-xs text-gray-400">
              {note}
            </p>
          ))}
        </Card>
      ))}
    </>
  );
}

function ReportsList({ project, revision }: { project: ReportsProject; revision: unknown }) {
  const s = useOperationsReports(source, project, revision);
  useVisibleIntervalRefresh(s.reload, AUTONOMY_REFRESH_MS);
  const { data, draft } = s;
  const problem = s.failed && <Failed text={REPORTS_COPY.failed} onRetry={() => void s.reload()} />;
  if (!data || !draft) return problem || <p className="text-sm text-gray-500">Loading…</p>;
  const locked = !data.canChange || s.busy;
  return (
    <>
      {problem}
      <Card title={REPORTS_COPY.schedule} testId="reports-schedule">
        <p className="text-sm text-gray-400" data-testid="reports-schedule-text">
          {reportScheduleText(data.schedule)}. Next: {reportTime(data.nextAt)}.
        </p>
        <form
          className="flex flex-wrap items-end gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            void s.saveSchedule();
          }}
        >
          <label className="space-y-1 text-xs text-gray-500">
            <span className="block">{REPORTS_COPY.every}</span>
            <select
              className={FIELD}
              disabled={locked}
              value={draft.every}
              onChange={(e) => s.change({ every: e.target.value as ReportFrequency })}
              data-testid="reports-every"
            >
              {REPORT_FREQUENCIES.map((every) => (
                <option key={every} value={every}>
                  {REPORT_FREQUENCY_LABELS[every]}
                </option>
              ))}
            </select>
          </label>
          {draft.every === 'week' && (
            <label className="space-y-1 text-xs text-gray-500">
              <span className="block">{REPORTS_COPY.weekday}</span>
              <select
                className={FIELD}
                disabled={locked}
                value={draft.weekday}
                onChange={(e) => s.change({ weekday: Number(e.target.value) })}
                data-testid="reports-weekday"
              >
                {WEEKDAYS.map((day, i) => (
                  <option key={day} value={i}>
                    {day}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label className="space-y-1 text-xs text-gray-500">
            <span className="block">{REPORTS_COPY.hour}</span>
            <select
              className={FIELD}
              disabled={locked}
              value={draft.hour}
              onChange={(e) => s.change({ hour: Number(e.target.value) })}
              data-testid="reports-hour"
            >
              {Array.from({ length: 24 }, (_, hour) => (
                <option key={hour} value={hour}>
                  {reportHourLabel(hour)}
                </option>
              ))}
            </select>
          </label>
          {data.canChange && (
            <button
              type="submit"
              disabled={locked || !s.changed}
              className="rounded-lg bg-gray-700 px-3 py-1.5 text-sm text-white hover:bg-gray-600 disabled:opacity-50"
              data-testid="reports-save"
            >
              {REPORTS_COPY.save}
            </button>
          )}
        </form>
        {!data.canChange && <p className="text-xs text-gray-500">{REPORTS_COPY.scheduleAsk}</p>}
        {s.problem && (
          <p className="text-sm text-red-400" role="alert">
            {s.problem}
          </p>
        )}
      </Card>
      {data.reports.length === 0 ? (
        <p className="text-sm text-gray-500" data-testid="reports-none">
          {REPORTS_COPY.none}
        </p>
      ) : (
        <ul className="space-y-2">
          {data.reports.map((report) => (
            <li key={report.id}>
              <a
                href={reportRoute(project.id, report.id)}
                className="block rounded-xl border border-gray-800 bg-gray-900/40 p-4 hover:border-gray-600"
                data-testid="reports-item"
              >
                <span className="text-sm text-gray-200">{reportPeriod(report)}</span>
                <span className="block text-xs text-gray-400">{report.headline}</span>
                {report.waiting > 0 && (
                  <span className="block text-xs text-amber-300">
                    {countText(report.waiting, 'thing')} waiting for you
                  </span>
                )}
              </a>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

/** The operations reports of a project with the self-running option on. Nothing for any other. */
export default function OperationsReportsPage({
  project,
  reportId,
  revision,
}: {
  project: ReportsProject;
  /** Shows this report instead of the list. */
  reportId?: string | null;
  /** The project list. A new one means something changed on the server. */
  revision?: unknown;
}) {
  if (!hasReports(project)) return null;
  return (
    <div className="mx-auto max-w-3xl space-y-4" data-testid="operations-reports-page">
      <div className="flex items-center gap-2">
        <CalendarDays className="text-emerald-400" size={20} />
        <h2 className="text-xl font-semibold text-gray-100">
          {project.name} · {REPORTS_COPY.title}
        </h2>
      </div>
      {reportId ? (
        <Report key={reportId} project={project} reportId={reportId} revision={revision} />
      ) : (
        <>
          <p className="text-sm text-gray-500">{REPORTS_COPY.hint}</p>
          <ReportsList key={project.id} project={project} revision={revision} />
        </>
      )}
    </div>
  );
}

import { useCallback, useMemo, useState } from 'react';
import { useLoaded, useSave, type ListedProject } from './useProjectAutonomy.js';
import {
  hasReports,
  type OperationsReportWire,
  type OperationsReportsWire,
  type ReportSchedule,
} from '../utils/operationsReport.js';

/** The API calls of one client. Must keep its identity between renders. */
export interface OperationsReportsSource {
  list: (projectId: string) => Promise<OperationsReportsWire>;
  get: (projectId: string, reportId: string) => Promise<OperationsReportWire>;
  saveSchedule: (projectId: string, schedule: ReportSchedule) => Promise<unknown>;
}

/** The calls both clients' `api` objects have. */
interface OperationsReportsApi {
  getOperationsReports: OperationsReportsSource['list'];
  getOperationsReport: OperationsReportsSource['get'];
  saveOperationsReportSchedule: OperationsReportsSource['saveSchedule'];
}

/** Call it once per module: the hooks load again for a new source. */
export const reportsSourceFrom = (api: OperationsReportsApi): OperationsReportsSource => ({
  list: (projectId) => api.getOperationsReports(projectId),
  get: (projectId, reportId) => api.getOperationsReport(projectId, reportId),
  saveSchedule: (projectId, schedule) => api.saveOperationsReportSchedule(projectId, schedule),
});

/** The reports of a self-running project and its schedule. Asks for nothing on any other. */
export function useOperationsReports(
  source: OperationsReportsSource,
  project: ListedProject | null | undefined,
  revision: unknown,
) {
  const shown = hasReports(project) ? project : null;
  const { projectId, data, failed, reload } = useLoaded(source.list, shown, revision);
  const { busy, problem, save } = useSave(reload, undefined);
  /** What the form holds that is not saved, for the project it was typed in. */
  const [edit, setEdit] = useState<{ projectId: string; schedule: ReportSchedule } | null>(null);
  const draft = edit && edit.projectId === projectId ? edit.schedule : (data?.schedule ?? null);
  return {
    ...{ data, failed, reload, busy, problem, draft },
    changed: !!draft && !!data && JSON.stringify(draft) !== JSON.stringify(data.schedule),
    change: (patch: Partial<ReportSchedule>) => {
      if (projectId && draft) setEdit({ projectId, schedule: { ...draft, ...patch } });
    },
    saveSchedule: async () => {
      if (!projectId || !draft) return;
      if (await save(() => source.saveSchedule(projectId, draft))) setEdit(null);
    },
  };
}

/** How often to `reload` a report while it is `settling`. */
export const REPORT_SETTLING_REFRESH_MS = 10_000;

/**
 * One report. Nothing tells a client that its summary or email is done, so the page has to
 * reload it every {@link REPORT_SETTLING_REFRESH_MS} while `settling`.
 */
export function useOperationsReport(
  source: OperationsReportsSource,
  project: ListedProject | null | undefined,
  reportId: string,
  revision: unknown,
) {
  const shown = useMemo(() => (hasReports(project) ? project : null), [project]);
  const load = useCallback((id: string) => source.get(id, reportId), [source, reportId]);
  const { data, failed, reload } = useLoaded(load, shown, revision);
  const report = data?.id === reportId ? data : null;
  return { report, settling: report?.settling === true, failed, reload };
}

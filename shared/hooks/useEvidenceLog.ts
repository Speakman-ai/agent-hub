import { useCallback, useEffect, useRef, useState } from 'react';
import {
  EVIDENCE_COPY,
  evidenceQuery,
  evidenceWeek,
  hasEvidenceLog,
  shiftDays,
  type EvidenceDays,
  type EvidenceFormat,
  type EvidenceLogWire,
} from '../utils/securityEvidence.js';

/** The API calls of one client. Must keep its identity between renders. */
export interface EvidenceLogSource {
  read: (projectId: string, query: { from: string; to: string }) => Promise<EvidenceLogWire>;
  saveRetention: (projectId: string, days: number) => Promise<unknown>;
  /** Hands the file to the person. */
  save: (
    projectId: string,
    query: { from: string; to: string },
    format: EvidenceFormat,
    log: EvidenceLogWire,
  ) => Promise<unknown>;
}

const textOf = (err: unknown, fallback: string): string => {
  const { status, message } = (err ?? {}) as { status?: number; message?: string };
  if (status === 403 || /admin or owner/i.test(message ?? '')) return EVIDENCE_COPY.adminOnly;
  return fallback;
};

/** The evidence log of one project. Mount it again for another. Asks for nothing without one. */
export function useEvidenceLog(
  source: EvidenceLogSource,
  project: { id: string; autonomy?: unknown },
  now: () => number = Date.now,
) {
  const [days, setDays] = useState<EvidenceDays>(() => evidenceWeek(now()));
  const [log, setLog] = useState<EvidenceLogWire | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const asked = useRef(0);
  const query = evidenceQuery(days);
  const from = query?.from;
  const to = query?.to;
  const projectId = hasEvidenceLog(project) ? project.id : null;

  const load = useCallback(async () => {
    const nth = ++asked.current;
    if (!projectId || !from || !to) return setLog(null);
    try {
      const data = await source.read(projectId, { from, to });
      if (nth !== asked.current) return;
      setLog(data);
      setProblem(null);
    } catch (err) {
      if (nth !== asked.current) return;
      setLog(null);
      setProblem(textOf(err, EVIDENCE_COPY.failed));
    }
  }, [source, projectId, from, to]);

  useEffect(() => {
    void load();
  }, [load]);

  const act = async (work: () => Promise<unknown>, failed: string): Promise<void> => {
    setBusy(true);
    setProblem(null);
    try {
      await work();
    } catch (err) {
      setProblem(textOf(err, failed));
    } finally {
      setBusy(false);
    }
  };

  const shown = log && log.periodStart.slice(0, 10) === from && log.periodEnd.slice(0, 10) === to;
  return {
    ...{ days, busy, reload: load },
    problem: query ? problem : EVIDENCE_COPY.notDays,
    log: shown ? log : null,
    loading: !shown && !problem && query !== null,
    setDays,
    shift: (by: number) => setDays((current) => shiftDays(current, by)),
    exportAs: (format: EvidenceFormat) =>
      act(async () => {
        if (projectId && query && log) await source.save(projectId, query, format, log);
      }, EVIDENCE_COPY.exportFailed),
    setRetention: (retentionDays: number) =>
      act(async () => {
        if (!projectId) return;
        await source.saveRetention(projectId, retentionDays);
        await load();
      }, EVIDENCE_COPY.keepFailed),
  };
}

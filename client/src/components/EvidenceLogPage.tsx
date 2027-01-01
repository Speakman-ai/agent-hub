import { ClipboardList } from 'lucide-react';
import {
  EVIDENCE_COPY,
  EVIDENCE_KIND_LABELS,
  EVIDENCE_RETENTION_DAYS,
  evidenceControls,
  evidenceFileName,
  evidenceTime,
  hasEvidenceLog,
  personText,
  retentionNote,
  retentionText,
  type EvidenceEntry,
} from '@shared/utils/securityEvidence';
import { useEvidenceLog, type EvidenceLogSource } from '@shared/hooks/useEvidenceLog';
import { api } from '../utils/api';

const source: EvidenceLogSource = {
  read: (projectId, query) => api.getEvidenceLog(projectId, query),
  saveRetention: (projectId, days) => api.saveEvidenceRetention(projectId, days),
  save: async (projectId, query, format, log) => {
    const url = URL.createObjectURL(await api.exportEvidenceLog(projectId, query, format));
    const link = document.createElement('a');
    link.href = url;
    link.download = evidenceFileName(log, format);
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  },
};

const FIELD =
  'rounded-lg border border-gray-700 bg-gray-900 px-2 py-1.5 text-sm text-gray-200 disabled:opacity-60';
const BUTTON =
  'rounded-lg bg-gray-700 px-3 py-1.5 text-sm text-white hover:bg-gray-600 disabled:opacity-50';

function Entry({ entry }: { entry: EvidenceEntry }) {
  const controls = evidenceControls(entry);
  return (
    <li
      className="space-y-1 rounded-xl border border-gray-800 bg-gray-900/40 p-3 text-sm"
      data-testid="evidence-entry"
      data-kind={entry.kind}
    >
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className="rounded bg-gray-800 px-1.5 py-0.5 text-[11px] text-gray-400">
          {EVIDENCE_KIND_LABELS[entry.kind]}
        </span>
        {entry.route ? (
          <a href={entry.route} className="min-w-0 break-words text-sky-400 hover:underline">
            {entry.title}
          </a>
        ) : (
          <span className="min-w-0 break-words text-gray-200">{entry.title}</span>
        )}
        <span className="ml-auto text-xs text-gray-500">{evidenceTime(entry)}</span>
      </div>
      <p className="break-words text-gray-300" data-testid="evidence-result">
        {entry.result}
      </p>
      {entry.people.length > 0 && (
        <p className="break-words text-xs text-gray-400">
          {entry.people.map(personText).join(', ')}
        </p>
      )}
      {entry.details.map((detail) => (
        <p key={detail} className="break-words text-xs text-gray-500">
          {detail}
        </p>
      ))}
      {controls.length > 0 && <p className="text-xs text-gray-500">{controls.join(', ')}</p>}
      {entry.reference && (
        <p className="break-all font-mono text-[11px] text-gray-600">{entry.reference}</p>
      )}
    </li>
  );
}

function EvidenceLog({ project }: { project: { id: string; autonomy?: unknown } }) {
  const s = useEvidenceLog(source, project);
  const { log, days } = s;
  const changeRetention = (value: number): void => {
    const shorter = log !== null && value < log.retentionDays;
    if (shorter && !window.confirm(EVIDENCE_COPY.shorten(value))) return;
    void s.setRetention(value);
  };
  return (
    <>
      <div className="flex flex-wrap items-end gap-3">
        <label className="space-y-1 text-xs text-gray-500">
          <span className="block">{EVIDENCE_COPY.from}</span>
          <input
            type="date"
            className={FIELD}
            value={days.first}
            onChange={(e) => s.setDays({ ...days, first: e.target.value })}
            data-testid="evidence-from"
          />
        </label>
        <label className="space-y-1 text-xs text-gray-500">
          <span className="block">{EVIDENCE_COPY.to}</span>
          <input
            type="date"
            className={FIELD}
            value={days.last}
            onChange={(e) => s.setDays({ ...days, last: e.target.value })}
            data-testid="evidence-to"
          />
        </label>
        <button
          type="button"
          className={BUTTON}
          onClick={() => s.shift(-7)}
          data-testid="evidence-previous"
        >
          {EVIDENCE_COPY.previous}
        </button>
        <button
          type="button"
          className={BUTTON}
          onClick={() => s.shift(7)}
          data-testid="evidence-next"
        >
          {EVIDENCE_COPY.next}
        </button>
        {(['csv', 'json'] as const).map((format) => (
          <button
            key={format}
            type="button"
            className={BUTTON}
            disabled={!log || s.busy}
            onClick={() => void s.exportAs(format)}
            data-testid={`evidence-export-${format}`}
          >
            {format === 'csv' ? EVIDENCE_COPY.exportCsv : EVIDENCE_COPY.exportJson}
          </button>
        ))}
      </div>
      <p className="text-xs text-gray-500">{EVIDENCE_COPY.utc}</p>
      {s.problem && (
        <p className="text-sm text-red-400" role="alert" data-testid="evidence-problem">
          {s.problem}
        </p>
      )}
      {s.loading && <p className="text-sm text-gray-500">Loading…</p>}
      {log && (
        <>
          <div className="flex flex-wrap items-center gap-3 text-xs text-gray-400">
            <p className="min-w-0 flex-1" data-testid="evidence-retention-note">
              {retentionNote(log.retentionDays)}
            </p>
            <label className="flex items-center gap-2">
              {EVIDENCE_COPY.keep}
              <select
                className={FIELD}
                disabled={s.busy}
                value={log.retentionDays}
                onChange={(e) => changeRetention(Number(e.target.value))}
                data-testid="evidence-retention"
              >
                {EVIDENCE_RETENTION_DAYS.map((value) => (
                  <option key={value} value={value}>
                    {retentionText(value)}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {log.entries.length === 0 ? (
            <p className="text-sm text-gray-500" data-testid="evidence-none">
              {EVIDENCE_COPY.none}
            </p>
          ) : (
            <ul className="space-y-2">
              {log.entries.map((entry) => (
                <Entry key={entry.id} entry={entry} />
              ))}
            </ul>
          )}
        </>
      )}
    </>
  );
}

/** What was scanned, changed, deployed and approved. Nothing on a project without the option. */
export default function EvidenceLogPage({
  project,
}: {
  project: { id: string; name?: string; autonomy?: unknown };
}) {
  if (!hasEvidenceLog(project)) return null;
  return (
    <div className="mx-auto max-w-3xl space-y-4" data-testid="evidence-log-page">
      <div className="flex items-center gap-2">
        <ClipboardList className="text-emerald-400" size={20} />
        <h2 className="text-xl font-semibold text-gray-100">
          {project.name} · {EVIDENCE_COPY.title}
        </h2>
      </div>
      <p className="text-sm text-gray-500">{EVIDENCE_COPY.hint}</p>
      <EvidenceLog key={project.id} project={project} />
    </div>
  );
}

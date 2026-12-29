import { useState } from 'react';
import { canMarkQaMiss, type QaHistoryEntry } from '@shared/utils/qaHistory';
import { QA_MISS_NOTE_MAX, QA_REPORT_TEXT as TEXT } from '@shared/utils/qaReport';
import { api } from '../utils/api';
import { formatDateTime } from '../utils/time';

const button = 'text-xs text-blue-400 hover:text-blue-300 disabled:opacity-50';

/** "QA missed this" on a change: mark it with a note, or undo that. */
export default function QaMissedMark({
  projectId,
  entry,
  onChanged,
}: {
  projectId: string;
  entry: QaHistoryEntry;
  /** Settles once the change is read again. */
  onChanged: () => Promise<unknown>;
}) {
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const { missed } = entry;
  if (!missed && !canMarkQaMiss(entry)) return null;

  const save = async (request: () => Promise<unknown>) => {
    setBusy(true);
    setFailed(false);
    try {
      await request();
      await onChanged();
      setNote(null);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div data-testid="qa-missed" className="text-xs">
      {missed ? (
        <div className="rounded-md border border-amber-800/50 bg-amber-950/20 px-3 py-2 text-amber-200">
          <p className="font-medium">{TEXT.marked}</p>
          {missed.note ? <p className="whitespace-pre-wrap break-words">{missed.note}</p> : null}
          <p className="mt-0.5 flex flex-wrap gap-x-3 text-gray-400">
            {TEXT.by(missed.by, formatDateTime(missed.at))}
            <button
              type="button"
              className={button}
              disabled={busy}
              onClick={() => void save(() => api.clearQaMissed(projectId, entry.id))}
            >
              {TEXT.undo}
            </button>
          </p>
        </div>
      ) : note === null ? (
        <button type="button" className={button} onClick={() => setNote('')}>
          {TEXT.mark}
        </button>
      ) : (
        <form
          className="flex max-w-xl flex-col gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void save(() => api.markQaMissed(projectId, entry.id, note));
          }}
        >
          <p className="text-gray-400">{TEXT.markHelp}</p>
          <textarea
            value={note}
            onChange={(e) => setNote(e.target.value)}
            maxLength={QA_MISS_NOTE_MAX}
            rows={3}
            placeholder={TEXT.note}
            aria-label={TEXT.note}
            className="rounded-md border border-gray-700 bg-gray-950 px-2 py-1.5 text-sm text-gray-100 focus:border-blue-500 focus:outline-none"
          />
          <p className="flex gap-4">
            <button type="submit" className={button} disabled={busy}>
              {TEXT.save}
            </button>
            <button type="button" className={button} disabled={busy} onClick={() => setNote(null)}>
              {TEXT.cancel}
            </button>
          </p>
        </form>
      )}
      {failed ? (
        <p role="alert" className="mt-1 text-red-300">
          {TEXT.markFailed}
        </p>
      ) : null}
    </div>
  );
}

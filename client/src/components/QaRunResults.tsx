import { workbenchOverlay } from './codeview/workbenchOverlay';
import { useEffect, useState, type ReactNode } from 'react';
import { Check, ImageIcon, Stethoscope, Undo2, X } from 'lucide-react';
import { artifactRenderKind, isGenericArtifactType } from '@shared/utils/artifactView';
import type {
  QaCaseWire,
  QaResultWire,
  QaRunWire,
  QaScreenshotWire,
  QaVerdict,
} from '../utils/api';
import { fetchArtifactBlob } from '../utils/artifactContent';
import { VERDICT_CLASS, VERDICT_LABELS } from '../utils/qaLabels';
import SessionArtifactViewer from './SessionArtifactViewer';

/**
 * A run's results in case order. Results for cases no longer on the plan
 * (deleted since the run) follow, titled by id, so evidence never disappears.
 */
export function orderRunResults(
  results: QaResultWire[],
  cases: Pick<QaCaseWire, 'id' | 'title' | 'expected' | 'version'>[],
): Array<{
  result: QaResultWire;
  qaCase: Pick<QaCaseWire, 'id' | 'title' | 'expected' | 'version'> | null;
}> {
  const byCase = new Map(results.map((r) => [r.caseId, r]));
  const ordered = cases
    .filter((c) => byCase.has(c.id))
    .map((c) => ({ result: byCase.get(c.id)!, qaCase: c }));
  const known = new Set(cases.map((c) => c.id));
  const orphans = results
    .filter((r) => !known.has(r.caseId))
    .map((result) => ({ result, qaCase: null }));
  return [...ordered, ...orphans];
}

type LoadScreenshot = (sessionId: string, artifactId: string) => Promise<Blob>;

function ScreenshotThumb({
  sessionId,
  shot,
  loadBlob,
  onOpen,
}: {
  sessionId: string;
  loadBlob: LoadScreenshot;
  shot: QaScreenshotWire;
  onOpen: (contentType: string) => void;
}) {
  // Screenshots uploaded from a host without `file` were stored as generic
  // `.dat` blobs. The content route sniffs their bytes, so fetch those too and
  // trust the type it serves.
  const shouldFetch =
    artifactRenderKind(shot.contentType, shot.filename) === 'image' ||
    isGenericArtifactType(shot.contentType);
  const [url, setUrl] = useState<string | null>(null);
  const [servedType, setServedType] = useState<string | null>(null);

  useEffect(() => {
    if (!shouldFetch) return undefined;
    let disposed = false;
    let objectUrl = '';
    loadBlob(sessionId, shot.id)
      .then((blob) => {
        if (disposed || !blob.type.startsWith('image/')) return;
        objectUrl = URL.createObjectURL(blob);
        setServedType(blob.type);
        setUrl(objectUrl);
      })
      .catch(() => {
        /* the filename tile stays; the viewer reports the error on open */
      });
    return () => {
      disposed = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [shouldFetch, loadBlob, sessionId, shot.id]);

  return (
    <button
      type="button"
      onClick={() => onOpen(servedType ?? shot.contentType)}
      title={shot.filename}
      data-testid={`qa-screenshot-${shot.id}`}
      className="flex h-20 w-28 flex-shrink-0 items-center justify-center overflow-hidden rounded border border-gray-700 bg-gray-900 hover:border-blue-500"
    >
      {url ? (
        <img src={url} alt={shot.filename} className="h-full w-full object-cover" />
      ) : (
        <span className="flex flex-col items-center gap-1 px-1 text-[10px] text-gray-400">
          <ImageIcon size={14} />
          <span className="max-w-full truncate">{shot.filename}</span>
        </span>
      )}
    </button>
  );
}

/** Full-size view of one screenshot through the run session's artifact viewer. */
function ScreenshotViewer({
  sessionId,
  shot,
  loadBlob,
  onClose,
}: {
  sessionId: string;
  loadBlob: LoadScreenshot;
  shot: QaScreenshotWire;
  onClose: () => void;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div
      {...workbenchOverlay}
      role="dialog"
      aria-label={shot.filename}
      data-testid="qa-screenshot-viewer"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
      onClick={onClose}
    >
      <div
        className="flex h-[85vh] w-full max-w-5xl flex-col overflow-hidden rounded-lg border border-gray-700 bg-gray-950"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 border-b border-gray-800 px-3 py-2">
          <span className="truncate text-sm text-gray-200">{shot.filename}</span>
          <button
            type="button"
            aria-label="Close"
            data-testid="qa-screenshot-viewer-close"
            onClick={onClose}
            className="ml-auto text-gray-400 hover:text-gray-200"
          >
            <X size={16} />
          </button>
        </div>
        <div className="min-h-0 flex-1">
          <SessionArtifactViewer
            sessionId={sessionId}
            loadBlob={loadBlob}
            artifact={{ id: shot.id, filename: shot.filename, contentType: shot.contentType }}
          />
        </div>
      </div>
    </div>
  );
}

export function QaScreenshotGallery({
  sessionId,
  screenshots,
  loadBlob = fetchArtifactBlob,
}: {
  sessionId: string | null;
  screenshots: QaScreenshotWire[];
  /** Stable; for a reader who may not open the artifacts of `sessionId` itself. */
  loadBlob?: LoadScreenshot;
}) {
  const [open, setOpen] = useState<QaScreenshotWire | null>(null);
  if (!sessionId || screenshots.length === 0) return null;
  return (
    <>
      <div className="flex flex-wrap gap-2" data-testid="qa-screenshot-gallery">
        {screenshots.map((shot) => (
          <ScreenshotThumb
            key={shot.id}
            sessionId={sessionId}
            shot={shot}
            loadBlob={loadBlob}
            onOpen={(contentType) => setOpen({ ...shot, contentType })}
          />
        ))}
      </div>
      {open && (
        <ScreenshotViewer
          sessionId={sessionId}
          shot={open}
          loadBlob={loadBlob}
          onClose={() => setOpen(null)}
        />
      )}
    </>
  );
}

function Field({ label, text }: { label: string; text: string }) {
  return (
    <div className="min-w-0 flex-1">
      <div className="text-[11px] uppercase tracking-wide text-gray-500">{label}</div>
      <div className="whitespace-pre-wrap break-words text-xs text-gray-300">
        {text.trim() || <span className="text-gray-600">None recorded</span>}
      </div>
    </div>
  );
}

/** Verdicts that get a Troubleshoot button; matches the server's rule. */
export const TROUBLESHOOT_VERDICTS: ReadonlySet<QaResultWire['verdict']> = new Set([
  'fail',
  'needs_change',
  'blocked',
]);

/**
 * The override a person can apply to a result: pass for anything else, fail
 * for a pass. Pure.
 */
export function overrideTarget(verdict: QaVerdict): QaVerdict {
  return verdict === 'pass' ? 'fail' : 'pass';
}

export default function QaRunResults({
  run,
  cases,
  onOpenCard,
  onTroubleshoot,
  onOverride,
  videoLinks,
}: {
  run: Pick<QaRunWire, 'id' | 'sessionId' | 'results'> & Partial<Pick<QaRunWire, 'status'>>;
  cases: Pick<QaCaseWire, 'id' | 'title' | 'expected' | 'version'>[];
  onOpenCard?: (cardId: string) => void;
  /** Opens a dev session seeded with this result; rejects with the error to show. */
  onTroubleshoot?: (caseId: string) => Promise<void>;
  /** Overrides one verdict; rejects with the error to show. Offered on finished runs only. */
  onOverride?: (caseId: string, verdict: QaVerdict) => Promise<void>;
  /** Links that open the run's video at a case. */
  videoLinks?: (caseId: string, title: string) => ReactNode;
}) {
  const [pending, setPending] = useState<string | null>(null);
  const [overriding, setOverriding] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const rows = orderRunResults(run.results ?? [], cases);
  const canOverride = !!onOverride && (run.status === 'passed' || run.status === 'failed');

  const override = async (caseId: string, verdict: QaVerdict) => {
    if (!onOverride || pending) return;
    setPending(caseId);
    setOverriding(true);
    setErrors(({ [caseId]: _drop, ...rest }) => rest);
    try {
      await onOverride(caseId, verdict);
    } catch (e) {
      const message = e instanceof Error ? e.message : 'Failed to override the verdict';
      setErrors((cur) => ({ ...cur, [caseId]: message }));
    } finally {
      setPending(null);
      setOverriding(false);
    }
  };

  const troubleshoot = async (caseId: string) => {
    if (!onTroubleshoot || pending) return;
    setPending(caseId);
    setErrors(({ [caseId]: _drop, ...rest }) => rest);
    try {
      await onTroubleshoot(caseId);
    } catch (e) {
      const message = e instanceof Error ? e.message : 'Failed to open a troubleshoot session';
      setErrors((cur) => ({ ...cur, [caseId]: message }));
    } finally {
      setPending(null);
      setOverriding(false);
    }
  };

  if (rows.length === 0) {
    return (
      <div className="px-3 py-2 text-xs text-gray-500" data-testid="qa-run-results-empty">
        No results recorded yet.
      </div>
    );
  }
  return (
    <ul className="flex flex-col divide-y divide-gray-800" data-testid={`qa-run-results-${run.id}`}>
      {rows.map(({ result, qaCase }) => {
        const canTroubleshoot =
          !!onTroubleshoot && !!qaCase && TROUBLESHOOT_VERDICTS.has(result.verdict);
        return (
          <li
            key={result.id}
            className="flex flex-col gap-2 px-3 py-2"
            data-testid={`qa-result-${result.caseId}`}
          >
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <span className="text-gray-100">
                {qaCase?.title ?? `Deleted case ${result.caseId}`}
              </span>
              <span
                className={`text-xs ${VERDICT_CLASS[result.verdict]}`}
                data-testid="qa-result-verdict"
              >
                {VERDICT_LABELS[result.verdict]}
              </span>
              {qaCase && result.caseVersion !== qaCase.version && (
                <span className="text-[11px] text-gray-500">
                  recorded against v{result.caseVersion}
                </span>
              )}
              {result.override && (
                <span className="text-[11px] text-gray-500" data-testid="qa-result-overridden">
                  set by a person · agent said {VERDICT_LABELS[result.override.originalVerdict]}
                </span>
              )}
              {videoLinks?.(result.caseId, qaCase?.title ?? 'Deleted case')}
              {canOverride && (
                <span className="ml-auto inline-flex items-center gap-2">
                  {result.override && (
                    <button
                      type="button"
                      data-testid="qa-result-override-undo"
                      title="Restore the agent's verdict"
                      disabled={pending !== null}
                      onClick={() => void override(result.caseId, result.override!.originalVerdict)}
                      className="inline-flex items-center gap-1 rounded-full border border-gray-700 px-2 py-0.5 text-[11px] text-gray-300 hover:bg-gray-800 disabled:opacity-60"
                    >
                      <Undo2 size={11} />
                      Undo
                    </button>
                  )}
                  <button
                    type="button"
                    data-testid="qa-result-override"
                    title="Override the agent's verdict for this case"
                    disabled={pending !== null}
                    onClick={() => void override(result.caseId, overrideTarget(result.verdict))}
                    className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] disabled:opacity-60 ${
                      overrideTarget(result.verdict) === 'pass'
                        ? 'border-emerald-900 text-emerald-300 hover:bg-emerald-950'
                        : 'border-red-900 text-red-300 hover:bg-red-950'
                    }`}
                  >
                    {overrideTarget(result.verdict) === 'pass' ? (
                      <Check size={11} />
                    ) : (
                      <X size={11} />
                    )}
                    {overriding && pending === result.caseId
                      ? 'Saving…'
                      : overrideTarget(result.verdict) === 'pass'
                        ? 'Mark pass'
                        : 'Mark fail'}
                  </button>
                </span>
              )}
              {canTroubleshoot && (
                <button
                  type="button"
                  data-testid="qa-result-troubleshoot"
                  title="Open a dev agent session with this result's context"
                  disabled={pending !== null}
                  onClick={() => void troubleshoot(result.caseId)}
                  className={`${canOverride ? '' : 'ml-auto '}inline-flex items-center gap-1 rounded-full border border-blue-900 px-2 py-0.5 text-[11px] text-blue-300 hover:bg-blue-950 disabled:opacity-60`}
                >
                  <Stethoscope size={11} />
                  {!overriding && pending === result.caseId ? 'Opening…' : 'Troubleshoot'}
                </button>
              )}
              {result.findingCardId && (
                <button
                  type="button"
                  data-testid="qa-result-finding"
                  disabled={!onOpenCard}
                  onClick={() => onOpenCard?.(result.findingCardId!)}
                  className={`${canTroubleshoot ? '' : 'ml-auto '}rounded-full border border-red-900 px-2 py-0.5 text-[11px] text-red-300 hover:bg-red-950 disabled:opacity-60`}
                >
                  Finding card
                </button>
              )}
            </div>
            {errors[result.caseId] && (
              <div className="text-xs text-red-400" data-testid="qa-result-troubleshoot-error">
                {errors[result.caseId]}
              </div>
            )}
            <div className="flex flex-col gap-2 sm:flex-row">
              <Field label="Expected" text={qaCase?.expected ?? ''} />
              <Field label="Actual" text={result.actual} />
            </div>
            {result.notes.trim() && <Field label="Notes" text={result.notes} />}
            <QaScreenshotGallery sessionId={run.sessionId} screenshots={result.screenshots} />
          </li>
        );
      })}
    </ul>
  );
}

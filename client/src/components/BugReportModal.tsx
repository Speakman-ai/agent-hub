import { workbenchOverlay } from './codeview/workbenchOverlay';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Bug, Camera, ImagePlus, Loader2, Paperclip, X } from 'lucide-react';
import { MAX_BUG_REPORT_ATTACHMENTS, captureScreenshot, submitBugReport } from '../utils/bugReport';
import { flushSessionReplayRefWithReason } from '../utils/sessionReplay';

const BUG_REPORT_REPLAY_FLUSH_TIMEOUT_MS = 30_000;

// Matches the intake's byte-sniffed allowlist (server/support-ticket-attachments.ts)
// so the OS picker offers only files the server will keep.
export const BUG_REPORT_ATTACHMENT_ACCEPT =
  'image/png,image/jpeg,image/webp,image/gif,application/pdf,video/mp4,video/quicktime,video/webm,application/zip,.zip,.txt,.log,.json,.har,.csv,.md';

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

const SEVERITIES = [
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
  { value: 'critical', label: 'Critical' },
];

export default function BugReportModal({
  isOpen,
  onClose,
  initialScreenshotBlob,
  initialScreenshotMissReason,
  projectId,
  agentId,
  onToast,
  descriptionPrefix,
}: any) {
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [severity, setSeverity] = useState('medium');
  const [screenshotBlob, setScreenshotBlob] = useState(initialScreenshotBlob || null);
  const [screenshotMissReason, setScreenshotMissReason] = useState(
    initialScreenshotMissReason || null,
  );
  const [submitting, setSubmitting] = useState(false);
  const [retaking, setRetaking] = useState(false);
  const [error, setError] = useState<any>(null);
  const [hidden, setHidden] = useState(false);
  const [files, setFiles] = useState<File[]>([]);
  const [filesNotice, setFilesNotice] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [addingShot, setAddingShot] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Reset state whenever the modal is (re)opened.
  useEffect(() => {
    if (isOpen) {
      setTitle('');
      setDescription('');
      setSeverity('medium');
      setScreenshotBlob(initialScreenshotBlob || null);
      setScreenshotMissReason(initialScreenshotMissReason || null);
      setError(null);
      setSubmitting(false);
      setRetaking(false);
      setHidden(false);
      setFiles([]);
      setFilesNotice(null);
      setDragOver(false);
      setAddingShot(false);
    }
  }, [isOpen, initialScreenshotBlob, initialScreenshotMissReason]);

  // Build an object URL for the preview and revoke it when the blob changes.
  const previewUrl = useMemo(() => {
    if (!screenshotBlob) return null;
    return URL.createObjectURL(screenshotBlob);
  }, [screenshotBlob]);

  useEffect(() => {
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    };
  }, [previewUrl]);

  if (!isOpen) return null;

  // The submit handler has already captured `files`; anything added now would
  // show in the list but never reach the report.
  const addFiles = (picked: File[]) => {
    if (!picked.length || submitting) return;
    setFiles((cur) => {
      const next = [...cur, ...picked];
      const dropped = next.length - MAX_BUG_REPORT_ATTACHMENTS;
      setFilesNotice(
        dropped > 0
          ? `Only ${MAX_BUG_REPORT_ATTACHMENTS} files can be attached; ${dropped} not added.`
          : null,
      );
      return next.slice(0, MAX_BUG_REPORT_ATTACHMENTS);
    });
  };

  // Pasting an image or file anywhere in the dialog attaches it. Plain text
  // pastes fall through to the focused input untouched.
  const handlePaste = (e: any) => {
    const pasted: File[] = Array.from(e.clipboardData?.files || []);
    if (!pasted.length) return;
    if (submitting) {
      e.preventDefault();
      return;
    }
    e.preventDefault();
    addFiles(
      pasted.map((f, i) =>
        f.name && f.name !== 'image.png'
          ? f
          : new File([f], `pasted-${Date.now()}-${i + 1}.png`, { type: f.type || 'image/png' }),
      ),
    );
  };

  const handleAddScreenshot = async () => {
    setAddingShot(true);
    setError(null);
    setHidden(true);
    try {
      await new Promise((r: any) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const blob = await captureScreenshot();
      const n = files.filter((f) => /^screenshot-\d+\.png$/.test(f.name)).length + 2;
      addFiles([new File([blob], `screenshot-${n}.png`, { type: 'image/png' })]);
    } catch (err: any) {
      setError(`Screenshot failed: ${err?.message || String(err)}`);
    } finally {
      setHidden(false);
      setAddingShot(false);
    }
  };

  const handleRetake = async () => {
    setRetaking(true);
    setError(null);
    // Hide the modal for a tick so the fresh capture doesn't include it.
    setHidden(true);
    try {
      // Wait two animation frames to let the DOM repaint without the modal.
      await new Promise((r: any) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const blob = await captureScreenshot();
      setScreenshotBlob(blob);
      setScreenshotMissReason(null);
    } catch (err: any) {
      setError(`Screenshot failed: ${err?.message || String(err)}`);
      setScreenshotMissReason('retake-capture-failed');
    } finally {
      setHidden(false);
      setRetaking(false);
    }
  };

  const handleSubmit = async (e: any) => {
    e.preventDefault();
    if (!title.trim() || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      // Flush the trailing replay window (if recording is active) and attach
      // the ref so the intake agent can investigate the session.
      let replayRef = null;
      // When no replay attaches because capture was inactive or unreplayable,
      // record why so the ticket is self-diagnosing. Replay upload is
      // best-effort; it must never block the bug report itself.
      let replayMissReason = null;
      try {
        let flush = await flushSessionReplayRefWithReason(
          { trigger: 'bug-report' },
          BUG_REPORT_REPLAY_FLUSH_TIMEOUT_MS,
        );
        if (!flush.ref && flush.reason === 'upload-failed') {
          flush = await flushSessionReplayRefWithReason(
            { trigger: 'bug-report', retry: true },
            BUG_REPORT_REPLAY_FLUSH_TIMEOUT_MS,
          );
        }
        replayRef = flush.ref;
        replayMissReason = flush.reason;
      } catch {
        replayMissReason = 'upload-failed';
      }
      await submitBugReport({
        title,
        description: [descriptionPrefix, description].filter(Boolean).join('\n\n'),
        severity,
        screenshotBlob,
        screenshotMissReason: screenshotBlob ? null : screenshotMissReason,
        attachments: files,
        projectId,
        agentId,
        replayRef,
        replayMissReason,
      });
      if (typeof onToast === 'function') {
        onToast(
          "Bug reported — the intake agent is processing your report. It'll appear on the board shortly.",
          'info',
        );
      }
      onClose();
    } catch (err: any) {
      setError(err?.message || 'Failed to submit bug report');
    } finally {
      setSubmitting(false);
    }
  };

  if (hidden) {
    // Still mounted (keeps state) but invisible during re-capture.
    return null;
  }

  const canSubmit = !!title.trim() && !submitting;
  const attachmentsFull = files.length >= MAX_BUG_REPORT_ATTACHMENTS;

  return (
    <div
      {...workbenchOverlay}
      className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Report a bug"
    >
      <div className="bg-gray-900 border border-gray-700 rounded-xl w-full max-w-xl shadow-2xl flex flex-col max-h-[90vh]">
        <div className="flex items-center justify-between p-4 border-b border-gray-700">
          <h3 className="text-lg font-semibold text-white flex items-center gap-2">
            <Bug size={20} className="text-rose-400" />
            Report a bug
          </h3>
          <button
            type="button"
            onClick={onClose}
            className="text-gray-400 hover:text-white p-1"
            aria-label="Close"
          >
            <X size={18} />
          </button>
        </div>

        <form
          onSubmit={handleSubmit}
          onPaste={handlePaste}
          className="p-4 space-y-4 overflow-y-auto"
        >
          <div>
            <label htmlFor="bug-title" className="block text-sm text-gray-400 mb-1.5">
              Title <span className="text-rose-400">*</span>
            </label>
            <input
              id="bug-title"
              type="text"
              value={title}
              onChange={(e: any) => setTitle(e.target.value)}
              placeholder="Short summary of the issue"
              maxLength={200}
              required
              className="w-full bg-gray-800 border border-gray-600 rounded-lg px-3 py-2 text-white text-sm focus:border-blue-500 focus:outline-none"
            />
            <p className="text-xs text-gray-500 mt-1 text-right">{title.length}/200</p>
          </div>

          <div>
            <label htmlFor="bug-description" className="block text-sm text-gray-400 mb-1.5">
              Description
            </label>
            <textarea
              id="bug-description"
              rows={4}
              value={description}
              onChange={(e: any) => setDescription(e.target.value)}
              placeholder="Steps to reproduce, expected vs. actual behavior, context…"
              className="w-full bg-gray-800 border border-gray-600 rounded-lg px-3 py-2 text-white text-sm focus:border-blue-500 focus:outline-none resize-y"
            />
            <p className="text-xs text-gray-500 mt-1">
              Optional. Included in the report body sent to intake.
            </p>
          </div>

          <div>
            <label htmlFor="bug-severity" className="block text-sm text-gray-400 mb-1.5">
              Severity
            </label>
            <select
              id="bug-severity"
              value={severity}
              onChange={(e: any) => setSeverity(e.target.value)}
              className="w-full bg-gray-800 border border-gray-600 rounded-lg px-3 py-2 text-white text-sm focus:border-blue-500 focus:outline-none"
            >
              {SEVERITIES.map((s: any) => (
                <option key={s.value} value={s.value}>
                  {s.label}
                </option>
              ))}
            </select>
            <p className="text-xs text-gray-500 mt-1">
              Submitted with your report; the intake workflow maps this to the new card&apos;s
              priority.
            </p>
          </div>

          <div>
            <div className="flex items-center justify-between mb-1.5">
              <span className="text-sm text-gray-400">Screenshot</span>
              <button
                type="button"
                onClick={handleRetake}
                disabled={retaking || submitting}
                className="flex items-center gap-1.5 text-xs text-gray-300 hover:text-white bg-gray-800 hover:bg-gray-700 border border-gray-600 rounded-md px-2 py-1 disabled:opacity-50"
              >
                {retaking ? <Loader2 size={12} className="animate-spin" /> : <Camera size={12} />}
                Retake screenshot
              </button>
            </div>
            {previewUrl ? (
              <div className="rounded-lg border border-gray-700 overflow-hidden bg-gray-950">
                <img
                  src={previewUrl}
                  alt="Bug report screenshot preview"
                  className="w-full max-h-64 object-contain"
                />
              </div>
            ) : (
              <div className="rounded-lg border border-dashed border-gray-700 bg-gray-950/60 px-3 py-6 text-center text-xs text-gray-500">
                No screenshot yet. Use &quot;Retake screenshot&quot; to capture the window; it is
                attached when you submit.
              </div>
            )}
          </div>

          <div>
            <div className="flex items-center justify-between mb-1.5">
              <span className="text-sm text-gray-400">Attachments</span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleAddScreenshot}
                  disabled={addingShot || retaking || submitting || attachmentsFull}
                  className="flex items-center gap-1.5 text-xs text-gray-300 hover:text-white bg-gray-800 hover:bg-gray-700 border border-gray-600 rounded-md px-2 py-1 disabled:opacity-50"
                >
                  {addingShot ? (
                    <Loader2 size={12} className="animate-spin" />
                  ) : (
                    <ImagePlus size={12} />
                  )}
                  Add screenshot
                </button>
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={submitting || attachmentsFull}
                  className="flex items-center gap-1.5 text-xs text-gray-300 hover:text-white bg-gray-800 hover:bg-gray-700 border border-gray-600 rounded-md px-2 py-1 disabled:opacity-50"
                >
                  <Paperclip size={12} />
                  Attach files
                </button>
              </div>
            </div>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept={BUG_REPORT_ATTACHMENT_ACCEPT}
              className="hidden"
              data-testid="bug-report-file-input"
              onChange={(e: any) => {
                const picked: File[] = Array.from(e.target.files || []);
                e.target.value = '';
                addFiles(picked);
              }}
            />
            <div
              data-testid="bug-report-dropzone"
              role="button"
              tabIndex={0}
              onClick={() => !attachmentsFull && !submitting && fileInputRef.current?.click()}
              onKeyDown={(e: any) => {
                if ((e.key === 'Enter' || e.key === ' ') && !attachmentsFull && !submitting) {
                  e.preventDefault();
                  fileInputRef.current?.click();
                }
              }}
              onDragOver={(e: any) => {
                e.preventDefault();
                setDragOver(true);
              }}
              onDragLeave={() => setDragOver(false)}
              onDrop={(e: any) => {
                e.preventDefault();
                setDragOver(false);
                addFiles(Array.from(e.dataTransfer?.files || []));
              }}
              className={`rounded-lg border border-dashed px-3 py-3 text-center text-xs cursor-pointer ${
                dragOver
                  ? 'border-blue-500 bg-blue-500/10 text-blue-300'
                  : 'border-gray-700 bg-gray-950/60 text-gray-500 hover:text-gray-300'
              }`}
            >
              Drop PDFs, images, or logs here, paste an image, or click to browse.
            </div>
            {files.length ? (
              <ul className="space-y-1 mt-2">
                {files.map((f, i) => (
                  <li
                    key={`${f.name}-${i}`}
                    className="flex items-center gap-2 rounded-md border border-gray-700 bg-gray-950/60 px-2 py-1 text-xs text-gray-300"
                  >
                    <span className="min-w-0 flex-1 truncate">{f.name}</span>
                    <span className="shrink-0 text-gray-500">{formatBytes(f.size)}</span>
                    <button
                      type="button"
                      aria-label={`Remove ${f.name}`}
                      onClick={() => {
                        setFilesNotice(null);
                        setFiles((cur) => cur.filter((_, j) => j !== i));
                      }}
                      className="text-gray-500 hover:text-gray-200"
                    >
                      <X size={12} />
                    </button>
                  </li>
                ))}
              </ul>
            ) : null}
            {filesNotice ? <p className="text-xs text-amber-400 mt-1">{filesNotice}</p> : null}
            <p className="text-xs text-gray-500 mt-1">
              Up to {MAX_BUG_REPORT_ATTACHMENTS} files, 25 MB each: images, PDF, video, zip, or text
              logs.
            </p>
          </div>

          {error && (
            <div className="bg-red-500/10 border border-red-500/20 rounded-lg p-3">
              <p className="text-red-400 text-sm">{error}</p>
            </div>
          )}

          <div className="flex justify-end gap-3 pt-2">
            <button
              type="button"
              onClick={onClose}
              disabled={submitting}
              className="px-4 py-2 text-sm text-gray-400 hover:text-white transition-colors disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={!canSubmit}
              className="flex items-center gap-2 bg-rose-600 hover:bg-rose-500 disabled:bg-gray-700 disabled:text-gray-500 text-white text-sm font-medium px-4 py-2 rounded-lg transition-colors"
            >
              {submitting ? <Loader2 size={14} className="animate-spin" /> : <Bug size={14} />}
              {submitting ? 'Submitting…' : 'Submit bug report'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

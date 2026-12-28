import { workbenchOverlay } from './codeview/workbenchOverlay';
import { useEffect, useState } from 'react';
import { ImageIcon, X } from 'lucide-react';
import { artifactRenderKind, isGenericArtifactType } from '@shared/utils/artifactView';
import type { QaScreenshotWire } from '../utils/api';
import { fetchArtifactBlob } from '../utils/artifactContent';
import SessionArtifactViewer from './SessionArtifactViewer';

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

export default function QaScreenshotGallery({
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

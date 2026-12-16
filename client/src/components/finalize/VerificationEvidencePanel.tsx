import { workbenchOverlay } from '../codeview/workbenchOverlay';
import { useEffect, useRef, useState } from 'react';
import { CheckCircle2, XCircle, Clock, CircleAlert, Camera, X, Loader2 } from 'lucide-react';
import { api } from '../../utils/api';
import {
  buildEvidenceView,
  type EvidenceItem,
  type EvidenceItemState,
  EVIDENCE_PANEL_HINT,
  type VerificationGateRecord,
} from '@shared/utils/verificationEvidenceView';

/**
 * What the dev agent proved in the preview, shown above the diff in the
 * session Changes pane and on the native PR page: per changed feature, the
 * proof statement, its result and the screenshot. Read-only; it never changes
 * a Finalize outcome.
 */

const STATE_STYLE: Record<EvidenceItemState, { Icon: any; className: string }> = {
  passed: {
    Icon: CheckCircle2,
    className: 'text-emerald-300 border-emerald-600/50 bg-emerald-900/20',
  },
  failed: { Icon: XCircle, className: 'text-red-300 border-red-600/50 bg-red-900/20' },
  stale: { Icon: Clock, className: 'text-amber-300 border-amber-600/50 bg-amber-900/20' },
  unverified: {
    Icon: CircleAlert,
    className: 'text-amber-300 border-amber-600/50 bg-amber-900/20',
  },
  unverifiable: {
    Icon: CircleAlert,
    className: 'text-gray-300 border-gray-600/50 bg-gray-800/40',
  },
};

const TONE_CLASS: Record<string, string> = {
  ok: 'text-emerald-300',
  bad: 'text-red-300',
  warn: 'text-amber-300',
  muted: 'text-gray-500',
};

type LoadImage = (apiPath: string) => Promise<string>;

function EvidenceThumbnail({
  url,
  alt,
  loadImage,
  onOpen,
}: {
  url: string;
  alt: string;
  loadImage: LoadImage;
  onOpen: (src: string) => void;
}) {
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let cancelled = false;
    let objectUrl: string | null = null;
    setSrc(null);
    setFailed(false);
    loadImage(url)
      .then((u) => {
        objectUrl = u;
        if (cancelled) URL.revokeObjectURL?.(u);
        else setSrc(u);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL?.(objectUrl);
    };
  }, [url, loadImage]);

  if (failed) {
    return <span className="text-[11px] text-gray-500">Screenshot unavailable</span>;
  }
  if (!src) {
    return (
      <span className="inline-flex h-16 w-24 items-center justify-center rounded border border-gray-800 bg-gray-900">
        <Loader2 size={12} className="animate-spin text-gray-500" />
      </span>
    );
  }
  return (
    <button
      type="button"
      onClick={() => onOpen(src)}
      title="Open full screenshot"
      data-testid="verification-evidence-thumbnail"
      className="block shrink-0 overflow-hidden rounded border border-gray-700 hover:border-sky-500"
    >
      <img src={src} alt={alt} className="h-16 w-24 object-cover object-top" />
    </button>
  );
}

function EvidenceRow({
  item,
  loadImage,
  onOpenImage,
}: {
  item: EvidenceItem;
  loadImage: LoadImage;
  onOpenImage: (src: string, alt: string) => void;
}) {
  const { Icon, className } = STATE_STYLE[item.state];
  const alt = `${item.featureName} screenshot`;
  return (
    <li
      className="flex gap-3 px-3 py-2"
      data-testid="verification-evidence-item"
      data-state={item.state}
      data-feature={item.featureId}
    >
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-medium text-gray-100">{item.featureName}</span>
          <span
            className={`inline-flex items-center gap-1 rounded-full border px-1.5 py-0.5 text-[10px] font-medium ${className}`}
            data-testid="verification-evidence-state"
          >
            <Icon size={11} />
            {item.stateLabel}
          </span>
        </div>
        {item.proof.length > 0 ? (
          <ul className="mt-1 list-disc pl-4 text-xs text-gray-300">
            {item.proof.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        ) : null}
        {item.note ? <p className="mt-1 text-xs text-gray-400">{item.note}</p> : null}
        {item.state === 'unverified' ? (
          <p className="mt-1 text-[11px] text-amber-300/80">
            This feature changed and no one checked it in the preview.
          </p>
        ) : null}
      </div>
      {item.imageUrl ? (
        <EvidenceThumbnail
          url={item.imageUrl}
          alt={alt}
          loadImage={loadImage}
          onOpen={(src) => onOpenImage(src, alt)}
        />
      ) : item.state !== 'unverified' ? (
        <span className="flex h-16 w-24 shrink-0 items-center justify-center rounded border border-dashed border-gray-800 text-gray-600">
          <Camera size={14} />
        </span>
      ) : null}
    </li>
  );
}

export function VerificationEvidencePanel({
  gate,
  loadImage = api.fetchApiImageObjectUrl,
  className = '',
}: {
  gate: VerificationGateRecord | null | undefined;
  loadImage?: LoadImage;
  className?: string;
}) {
  const view = buildEvidenceView(gate);
  const [fullImage, setFullImage] = useState<{ src: string; alt: string } | null>(null);
  if (!view) return null;

  return (
    <section
      className={`border-b border-gray-800 bg-gray-900/40 ${className}`}
      data-testid="verification-evidence-panel"
      data-tone={view.tone}
    >
      <div className="flex items-center gap-2 px-3 py-1.5" title={EVIDENCE_PANEL_HINT}>
        <Camera size={13} className="text-sky-300" />
        <span className="text-xs font-semibold text-gray-200">Verification evidence</span>
        {view.items.length > 0 ? (
          <span
            className={`text-[11px] ${TONE_CLASS[view.tone]}`}
            data-testid="verification-evidence-headline"
          >
            {view.headline}
          </span>
        ) : null}
      </div>
      {view.items.length > 0 ? (
        <ul className="divide-y divide-gray-800/70">
          {view.items.map((item) => (
            <EvidenceRow
              key={item.key}
              item={item}
              loadImage={loadImage}
              onOpenImage={(src, alt) => setFullImage({ src, alt })}
            />
          ))}
        </ul>
      ) : null}
      {view.skipLine ? (
        <p className="px-3 pb-2 text-[11px] text-gray-500" data-testid="verification-evidence-skip">
          {view.skipLine}
        </p>
      ) : view.items.length === 0 ? (
        <p
          className="px-3 pb-2 text-[11px] text-gray-500"
          data-testid="verification-evidence-empty"
        >
          No verification evidence recorded.
        </p>
      ) : null}
      {fullImage ? (
        <div
          {...workbenchOverlay}
          role="dialog"
          aria-label={fullImage.alt}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-6"
          onClick={() => setFullImage(null)}
          data-testid="verification-evidence-full-image"
        >
          <button
            type="button"
            aria-label="Close screenshot"
            className="absolute right-4 top-4 rounded bg-gray-800 p-1.5 text-gray-200 hover:bg-gray-700"
            onClick={() => setFullImage(null)}
          >
            <X size={16} />
          </button>
          <img
            src={fullImage.src}
            alt={fullImage.alt}
            className="max-h-full max-w-full rounded shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          />
        </div>
      ) : null}
    </section>
  );
}

/**
 * Fetches a gate; refetches when `identity` or `reloadKey` changes. A reload
 * keeps the current gate on screen until the new one lands; a new identity
 * (another session or PR) clears it first. Errors render nothing.
 */
function useGate(load: (() => Promise<any>) | null, identity: string, reloadKey: string) {
  const [gate, setGate] = useState<VerificationGateRecord | null>(null);
  // The loader closure is rebuilt every render; the key carries its inputs.
  const loadRef = useRef(load);
  loadRef.current = load;
  const identityRef = useRef(identity);
  useEffect(() => {
    const run = loadRef.current;
    if (identityRef.current !== identity || !run) setGate(null);
    identityRef.current = identity;
    if (!run) return;
    let cancelled = false;
    Promise.resolve()
      .then(run)
      .then((g) => {
        if (!cancelled) setGate(g ?? null);
      })
      .catch(() => {
        if (!cancelled) setGate(null);
      });
    return () => {
      cancelled = true;
    };
  }, [identity, reloadKey]);
  return gate;
}

export function SessionVerificationEvidence({
  sessionId,
  reloadToken = 0,
  className,
}: {
  sessionId: string | null | undefined;
  reloadToken?: number;
  className?: string;
}) {
  const gate = useGate(
    sessionId ? () => api.getSessionVerification(sessionId) : null,
    String(sessionId ?? ''),
    String(reloadToken),
  );
  return <VerificationEvidencePanel gate={gate} className={className} />;
}

/** Native PRs only; a PR with no Hub session renders nothing. */
export function PullVerificationEvidence({
  projectId,
  prNumber,
  reloadKey,
  className,
}: {
  projectId: string | null | undefined;
  prNumber: number | null | undefined;
  reloadKey?: unknown;
  className?: string;
}) {
  const gate = useGate(
    projectId && prNumber
      ? () => api.getPullVerification(projectId, prNumber).then((r: any) => r?.gate ?? null)
      : null,
    `${projectId}:${prNumber}`,
    String(reloadKey ?? ''),
  );
  return <VerificationEvidencePanel gate={gate} className={className} />;
}

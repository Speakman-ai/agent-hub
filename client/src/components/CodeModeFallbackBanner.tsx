import { useState } from 'react';
import { CodeXml, Loader2, X } from 'lucide-react';

/**
 * Shown on a new local session's chat when its Code mode window could not
 * start: the reason, a Retry that tries Code mode again, and a dismiss.
 */
export default function CodeModeFallbackBanner({
  error,
  onRetry,
  onDismiss,
}: {
  error: string;
  onRetry: () => Promise<void>;
  onDismiss: () => void;
}) {
  const [retrying, setRetrying] = useState(false);
  return (
    <div
      role="alert"
      className="mx-3 mt-2 flex items-start gap-2 rounded-md border border-amber-800/60 bg-amber-950/40 px-3 py-2 text-xs text-amber-200"
      data-testid="code-mode-fallback"
    >
      <CodeXml size={14} className="mt-0.5 flex-shrink-0" />
      <div className="flex-1 min-w-0">
        <p className="font-medium">Code mode did not open, so this session opened here.</p>
        <p className="mt-0.5 break-words text-amber-300/80">{error}</p>
      </div>
      <button
        type="button"
        disabled={retrying}
        onClick={async () => {
          setRetrying(true);
          try {
            await onRetry();
          } finally {
            setRetrying(false);
          }
        }}
        className="flex-shrink-0 inline-flex items-center gap-1 rounded border border-amber-700 px-2 py-0.5 text-amber-100 hover:bg-amber-900/50 disabled:opacity-50"
        data-testid="code-mode-fallback-retry"
      >
        {retrying && <Loader2 size={11} className="animate-spin" />}
        Retry Code mode
      </button>
      <button
        type="button"
        aria-label="Dismiss"
        onClick={onDismiss}
        className="flex-shrink-0 text-amber-400 hover:text-amber-100"
      >
        <X size={12} />
      </button>
    </div>
  );
}

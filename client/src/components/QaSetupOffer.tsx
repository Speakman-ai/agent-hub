import { useCallback, useEffect, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { createUseQaSetupOffer } from '@shared/hooks/useQaSetupOffer';
import { QA_SETUP_EVENT_ACTION, QA_SETUP_OFFER_TEXT } from '@shared/utils/qaSetup';
import { api } from '../utils/api';

const useQaSetupOffer = createUseQaSetupOffer({ useCallback, useEffect, useRef, useState });

function subscribe(changed: (projectId: string | null) => void) {
  const onUpdate = (e: Event) => {
    const { detail } = e as CustomEvent<{ projectId?: string; action?: string }>;
    if (detail?.action === QA_SETUP_EVENT_ACTION) changed(detail.projectId ?? null);
  };
  window.addEventListener('qa_update', onUpdate);
  return () => window.removeEventListener('qa_update', onUpdate);
}

/** Offers "Set up QA" for a project that was just added. Nothing when there is no offer. */
export default function QaSetupOffer({
  projectId,
  onOpenSession,
  onNothing,
  className = 'border-b border-gray-800 bg-gray-900/60 px-4 py-2',
}: {
  projectId: string | null | undefined;
  onOpenSession: (session: { sessionId: string; agentId: string }) => void;
  onNothing?: () => void;
  className?: string;
}) {
  const { offer, busy, error, start, dismiss } = useQaSetupOffer({
    projectId,
    api,
    subscribe,
    onOpenSession,
    onNothing,
  });
  if (!offer) return null;
  return (
    <div className={`flex-shrink-0 text-xs ${className}`} data-testid="qa-setup-offer">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <p className="min-w-0 flex-1 basis-64 text-gray-300">{QA_SETUP_OFFER_TEXT[offer]}</p>
        <span className="flex flex-shrink-0 items-center gap-2">
          {offer === 'ready' && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void start()}
              className="inline-flex items-center gap-1.5 rounded-md border border-gray-600 px-2 py-1 text-gray-200 hover:bg-gray-800 disabled:opacity-50"
            >
              {busy && <Loader2 size={12} className="animate-spin" />}
              Set up QA
            </button>
          )}
          <button
            type="button"
            disabled={busy}
            onClick={() => void dismiss()}
            className="rounded-md px-2 py-1 text-gray-400 hover:text-gray-200 disabled:opacity-50"
          >
            {offer === 'ready' ? 'Not now' : 'Dismiss'}
          </button>
        </span>
      </div>
      {error && (
        <p className="mt-1 text-red-400" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

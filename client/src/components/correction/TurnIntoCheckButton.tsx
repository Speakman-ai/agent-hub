import { useState } from 'react';
import { api } from '../../utils/api';
import {
  CORRECTION_CHECK_STARTED_EVENT,
  TURN_INTO_CHECK_LABEL,
  type CorrectionCheckSourceType,
  type CorrectionCheckStartedDetail,
} from '@shared/utils/correctionCheck';

/**
 * "Turn into a check" on a user message or a reviewer finding. Starts the
 * correction-to-check session, then fires CORRECTION_CHECK_STARTED_EVENT so
 * App opens it.
 */
export default function TurnIntoCheckButton({
  sourceType,
  sourceId,
  className = 'text-xs text-blue-200/70 hover:text-white transition-colors',
}: {
  sourceType: CorrectionCheckSourceType;
  sourceId: string;
  className?: string;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const start = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api.startCorrectionCheck({ sourceType, sourceId });
      const detail: CorrectionCheckStartedDetail = {
        sessionId: res.session.sessionId,
        agentId: res.session.agentId,
        projectId: res.session.projectId,
      };
      window.dispatchEvent(new CustomEvent(CORRECTION_CHECK_STARTED_EVENT, { detail }));
    } catch (e: any) {
      setError(e?.message || 'Could not start the check session');
    } finally {
      setBusy(false);
    }
  };

  return (
    <span className="inline-flex items-center gap-2">
      <button
        type="button"
        data-testid="turn-into-check"
        onClick={start}
        disabled={busy}
        className={`${className} disabled:opacity-50`}
        title="Start a session that turns this correction into a lint rule, type, or test"
      >
        {busy ? 'Starting…' : TURN_INTO_CHECK_LABEL}
      </button>
      {error ? (
        <span role="alert" className="text-xs text-red-300">
          {error}
        </span>
      ) : null}
    </span>
  );
}

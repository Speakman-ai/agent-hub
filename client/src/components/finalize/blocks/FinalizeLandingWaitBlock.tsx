import { useEffect, useState } from 'react';
import { Clock } from 'lucide-react';
import {
  LANDING_WAIT_TITLE,
  landingWaitHiddenText,
  landingWaitText,
  parseFinalizeLandingWaitMetadata,
  type LandingWaitRuns,
} from '@shared/utils/finalizeTimeline';
import { OPEN_SESSION_EVENT } from '@shared/utils/correctionCheck';
import { api } from '../../../utils/api';
import { relativeTime } from '../../../utils/time';

/** A passed run started waiting for others to land; names those the viewer may see. */
export default function FinalizeLandingWaitBlock({ message }: any) {
  const meta = parseFinalizeLandingWaitMetadata(message.metadata);
  const isWait = meta !== null;
  const [ahead, setAhead] = useState<LandingWaitRuns | null>(null);

  useEffect(() => {
    setAhead(null);
    if (!isWait || !message.session_id || !message.id) return undefined;
    let cancelled = false;
    api
      .getLandingWaitRuns(message.session_id, message.id)
      .then((body) => {
        if (!cancelled) setAhead(body);
      })
      .catch(() => {
        // The count above still says why the run waits.
      });
    return () => {
      cancelled = true;
    };
  }, [isWait, message.session_id, message.id]);

  if (!meta) return null;
  const hiddenText = ahead ? landingWaitHiddenText(ahead) : null;
  return (
    <div className="flex justify-center mb-4" data-testid="finalize-landing-wait-block">
      <div className="max-w-[95%] sm:max-w-[80%] w-full border rounded-xl px-4 py-3 border-teal-700/40 bg-teal-950/20">
        <div className="flex items-center gap-2">
          <Clock className="w-4 h-4 shrink-0 text-teal-400" />
          <p className="text-sm font-medium text-teal-300">{LANDING_WAIT_TITLE}</p>
        </div>
        <p className="text-xs text-slate-400 mt-1">{landingWaitText(meta.aheadRunIds.length)}</p>
        {ahead && ahead.runs.length > 0 ? (
          <ul className="mt-1 space-y-0.5 text-xs text-slate-300" aria-label="Runs ahead">
            {ahead.runs.map(({ name, session }, i) => (
              <li key={session?.id ?? i} className="truncate">
                {session ? (
                  <button
                    type="button"
                    data-testid="finalize-landing-wait-session"
                    onClick={() =>
                      window.dispatchEvent(
                        new CustomEvent(OPEN_SESSION_EVENT, {
                          detail: { agentId: session.agentId, sessionId: session.id },
                        }),
                      )
                    }
                    className="text-sky-300 hover:text-sky-200 underline-offset-2 hover:underline"
                  >
                    {name}
                  </button>
                ) : (
                  name
                )}
              </li>
            ))}
            {hiddenText ? <li className="text-slate-500">{hiddenText}</li> : null}
          </ul>
        ) : null}
        {message.created_at ? (
          <div className="text-[11px] text-gray-600 mt-1.5">{relativeTime(message.created_at)}</div>
        ) : null}
      </div>
    </div>
  );
}

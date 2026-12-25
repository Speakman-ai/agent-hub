import { useEffect, useRef, useState } from 'react';
import { QA_SETUP_EVENT_ACTION, QA_SETUP_LINK_TEXT } from '@shared/utils/qaSetup';
import { api } from '../utils/api';
import { subscribeQaUpdates } from '../utils/qaUpdates';

const linkClass = 'underline-offset-2 hover:underline disabled:opacity-50';

/** "Set up QA" after a skipped QA stage, for people who may start it, until hidden for the project. */
export default function FinalizeQaSetupLink({
  projectId,
  onOpenSession,
}: {
  projectId: string;
  onOpenSession?: (agentId: string, sessionId: string) => void;
}) {
  const [offeredFor, setOfferedFor] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(0);

  useEffect(() => {
    const load = async () => {
      const mine = ++latest.current;
      // Not knowing means not offering it.
      const link = await api.getQaSetupLink(projectId).catch(() => null);
      if (latest.current === mine) setOfferedFor(link?.offered ? projectId : null);
    };
    void load();
    const stop = subscribeQaUpdates((event) => {
      if (event.projectId === projectId && event.action === QA_SETUP_EVENT_ACTION) void load();
    });
    return () => {
      latest.current += 1;
      stop();
    };
  }, [projectId]);

  if (offeredFor !== projectId) return null;
  const run = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const start = async () => {
    const { agentId, sessionId } = await api.startQaSetup(projectId);
    onOpenSession?.(agentId, sessionId);
  };
  const hide = async () => {
    await api.setQaSetupLinkHidden(projectId, true);
    latest.current += 1;
    setOfferedFor(null);
  };
  return (
    <div className="mt-1 text-xs" data-testid="finalize-qa-setup-link">
      <span className="inline-flex flex-wrap justify-center gap-x-3">
        <button
          type="button"
          disabled={busy}
          onClick={() => void run(start)}
          className={`text-blue-400 ${linkClass}`}
        >
          {QA_SETUP_LINK_TEXT.start}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => void run(hide)}
          className={`text-slate-500 ${linkClass}`}
        >
          {QA_SETUP_LINK_TEXT.hide}
        </button>
      </span>
      {error && (
        <p className="text-red-400" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

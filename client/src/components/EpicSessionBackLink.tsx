import { useEffect, useState } from 'react';
import { ArrowLeft } from 'lucide-react';
import { api } from '../utils/api';
import { epicSessionBackTarget, type EpicSessionBackTarget } from '../utils/epicSessionBack';

/**
 * Opens the epic session that started this chat. Shown on a worker even when
 * its spawned-from link was cleared and the orchestration rail is gone.
 */
export default function EpicSessionBackLink({
  session,
  projectId,
  sessions,
  onOpen,
}: {
  session: any;
  projectId?: string | null;
  sessions?: Array<{ id: string; name?: string | null; agent_id?: string | null }> | null;
  onOpen: (target: EpicSessionBackTarget) => void;
}) {
  const linkedEpicId = session?.linked_epic_id as string | null | undefined;
  const [epics, setEpics] = useState<Array<{
    id: string;
    name?: string | null;
    manager_session_id?: string | null;
    manager_agent_id?: string | null;
  }> | null>(null);

  useEffect(() => {
    if (!projectId || !linkedEpicId) {
      setEpics(null);
      return;
    }
    let cancelled = false;
    api
      .getEpics(projectId)
      .then((rows: unknown) => {
        if (!cancelled) setEpics(Array.isArray(rows) ? rows : []);
      })
      .catch(() => {
        if (!cancelled) setEpics([]);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, linkedEpicId]);

  const target = epicSessionBackTarget({
    sessionId: session?.id,
    spawnedFromSessionId: session?.spawned_from_session_id,
    linkedEpicId,
    epics,
    knownSessions: sessions,
  });
  if (!target) return null;

  return (
    <div className="shrink-0 border-b border-gray-800 bg-gray-950 px-3 py-1.5 md:px-6">
      <button
        type="button"
        data-testid="back-to-epic-session"
        onClick={() => onOpen(target)}
        className="flex max-w-full items-center gap-1.5 text-left text-xs text-sky-300 hover:text-sky-200"
      >
        <ArrowLeft size={12} className="shrink-0" aria-hidden />
        <span className="truncate">{target.name}</span>
      </button>
    </div>
  );
}

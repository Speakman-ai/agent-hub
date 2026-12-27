import { useCallback, useRef, useState } from 'react';
import { api } from '../utils/api';

/** Start one epic ticket's session, and open the session a ticket is linked to. */
export function useEpicTicketStart({
  projectId,
  sessionId,
  onChanged,
  onError,
  onNavigateToSession,
}: {
  projectId: string;
  /** The Epic mode session showing the epic, when there is one. */
  sessionId?: string;
  onChanged: () => Promise<unknown> | void;
  onError: (message: string | null) => void;
  onNavigateToSession?: (agentId: string, sessionId: string) => void;
}) {
  const [startingTicketId, setStartingTicketId] = useState<string | null>(null);
  const busyRef = useRef(false);

  const startTicket = useCallback(
    async (ticket: any) => {
      if (busyRef.current) return;
      busyRef.current = true;
      setStartingTicketId(ticket.id);
      onError(null);
      try {
        await api.startCardInEpic(projectId, ticket.id, sessionId);
        await onChanged();
      } catch (err: any) {
        onError(err?.message || 'Failed to start session');
      } finally {
        busyRef.current = false;
        setStartingTicketId(null);
      }
    },
    [projectId, sessionId, onChanged, onError],
  );

  const openTicketSession = useCallback(
    async (ticket: any) => {
      onError(null);
      try {
        const session = await api.getSession(ticket.session_id);
        if (session?.agent_id) onNavigateToSession?.(session.agent_id, ticket.session_id);
      } catch (err: any) {
        onError(err?.message || 'Failed to open session');
      }
    },
    [onNavigateToSession, onError],
  );

  return {
    startTicket,
    startingTicketId,
    openTicketSession: onNavigateToSession ? openTicketSession : undefined,
  };
}

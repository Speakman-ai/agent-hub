import { useMemo, useState } from 'react';
import { ChevronDown, Laptop, MessageSquare, Plus, Search } from 'lucide-react';
import TopBarMenu from './TopBarMenu';
import { hubAgentBaseId } from '@shared/utils/sessionRunSections';
import { LOCAL_LINKED_SESSION_TOOLTIP } from '../utils/sessionDerivedState';

export interface PickerSession {
  id: string;
  name?: string | null;
  agent_id?: string | null;
  agentName?: string | null;
  runner_kind?: string | null;
  runner_machine_name?: string | null;
  updated_at?: string | null;
  last_message_at?: string | null;
  created_at?: string | null;
  /** A linked project's local session, the sidebar's Local section. */
  local?: boolean;
  hub_runner_session?: boolean | null;
}

/**
 * This computer's runner copy of a Hub session: a marked row under a local
 * agent. The Hub row of the same session carries its real name, so the copy
 * (always named 'Cloud session') is left out, as the sidebar does.
 */
function isRunnerCopy(session: PickerSession): boolean {
  return session.hub_runner_session === true && !hubAgentBaseId(session.agent_id ?? null);
}

function stamp(session: PickerSession): string {
  return session.last_message_at || session.updated_at || session.created_at || '';
}

/**
 * Most recent first; one row per session id. Runner copies are dropped
 * unless the copy is the session in view.
 */
export function sortSessionsForPicker(
  sessions: PickerSession[],
  activeSessionId: string | null = null,
): PickerSession[] {
  const byId = new Map<string, PickerSession>();
  for (const session of sessions) {
    if (!session?.id || isRunnerCopy(session)) continue;
    if (!byId.has(session.id)) byId.set(session.id, session);
  }
  if (activeSessionId && !byId.has(activeSessionId)) {
    const active = sessions.find((s) => s?.id === activeSessionId);
    if (active) byId.set(active.id, active);
  }
  return [...byId.values()].sort((a, b) => stamp(b).localeCompare(stamp(a)));
}

export function filterSessionsForPicker(sessions: PickerSession[], query: string) {
  const q = query.trim().toLowerCase();
  if (!q) return sessions;
  return sessions.filter((s) =>
    [s.name, s.agentName, s.id].some((v) => (v || '').toLowerCase().includes(q)),
  );
}

/** The project's sessions with search, shared by the top bar picker and the Code pick page. */
export function SessionPickList({
  sessions,
  activeSessionId,
  onSelect,
  onNewSession,
  limit = 50,
  autoFocus = false,
}: {
  sessions: PickerSession[];
  activeSessionId: string | null;
  onSelect: (session: PickerSession) => void;
  onNewSession?: () => void;
  limit?: number;
  autoFocus?: boolean;
}) {
  const [query, setQuery] = useState('');
  const sorted = useMemo(
    () => sortSessionsForPicker(sessions, activeSessionId),
    [sessions, activeSessionId],
  );
  const shown = filterSessionsForPicker(sorted, query).slice(0, limit);
  return (
    <div data-testid="session-pick-list">
      <label className="mx-2 mb-1 flex items-center gap-1.5 rounded border border-gh-border bg-gh-canvas px-2 py-1">
        <Search size={12} className="shrink-0 text-gh-muted" />
        <input
          autoFocus={autoFocus}
          aria-label="Search sessions"
          placeholder="Search sessions"
          className="min-w-0 flex-1 bg-transparent text-[13px] text-gh-fg outline-none"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </label>
      {onNewSession && (
        <button
          type="button"
          role="menuitem"
          onClick={onNewSession}
          className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-gh-accent hover:bg-gh-overlay"
          data-testid="session-pick-new"
        >
          <Plus size={14} className="shrink-0" />
          New session
        </button>
      )}
      {shown.length === 0 ? (
        <div className="px-3 py-2 text-[12px] text-gh-muted">
          {query ? 'No matching sessions.' : 'No sessions in this project yet.'}
        </div>
      ) : (
        shown.map((session) => (
          <button
            key={session.id}
            type="button"
            role="menuitemradio"
            aria-checked={session.id === activeSessionId}
            onClick={() => onSelect(session)}
            data-testid={`session-pick-${session.id}`}
            className={`flex w-full min-w-0 items-center gap-2 px-3 py-1.5 text-left hover:bg-gh-overlay ${
              session.id === activeSessionId ? 'bg-gh-overlay text-gh-fg' : 'text-gh-fg'
            }`}
          >
            <MessageSquare size={13} className="shrink-0 text-gh-muted" />
            <span className="min-w-0 flex-1 truncate">{session.name || 'Untitled session'}</span>
            {session.local ? (
              <span
                className="shrink-0 rounded bg-emerald-900/60 px-1 text-[9px] font-medium uppercase tracking-wide text-emerald-300"
                title={LOCAL_LINKED_SESSION_TOOLTIP}
                aria-label="Local session"
                data-testid={`session-pick-local-${session.id}`}
              >
                Local
              </span>
            ) : session.runner_kind === 'desktop' ? (
              <span
                className="flex shrink-0 items-center gap-1 text-[11px] text-gh-muted"
                title={
                  session.runner_machine_name
                    ? `Runs on ${session.runner_machine_name}`
                    : 'Runs on a computer'
                }
              >
                <Laptop size={11} />
                Local
              </span>
            ) : null}
            {session.agentName && (
              <span className="max-w-[40%] shrink-0 truncate text-[11px] text-gh-muted">
                {session.agentName}
              </span>
            )}
          </button>
        ))
      )}
    </div>
  );
}

export default function SessionPicker({
  sessions,
  activeSessionId,
  onSelect,
  onNewSession,
  onOpen,
}: {
  sessions: PickerSession[];
  activeSessionId: string | null;
  onSelect: (session: PickerSession) => void;
  onNewSession?: () => void;
  /** Load the project's session lists when the picker opens. */
  onOpen?: () => void;
}) {
  const active = sessions.find((s) => s.id === activeSessionId) ?? null;
  return (
    <TopBarMenu
      label="Switch session"
      testId="topbar-session-picker"
      align="left"
      panelClassName="w-80"
      onOpen={onOpen}
      // Never wider than the slot the bar gives it, capped at 16rem.
      rootClassName="max-w-[16rem]"
      triggerClassName="inline-flex max-w-full min-w-0 items-center gap-1 rounded px-1.5 py-0.5 text-left align-middle text-gh-fg hover:bg-gh-overlay"
      trigger={
        <>
          <span className={`truncate ${active ? '' : 'text-gh-muted'}`}>
            {active ? active.name || 'Untitled session' : 'No session'}
          </span>
          <ChevronDown size={12} className="shrink-0 text-gh-muted" />
        </>
      }
    >
      {(close) => (
        <SessionPickList
          autoFocus
          sessions={sessions}
          activeSessionId={activeSessionId}
          onSelect={(session) => {
            close();
            onSelect(session);
          }}
          onNewSession={
            onNewSession
              ? () => {
                  close();
                  onNewSession();
                }
              : undefined
          }
        />
      )}
    </TopBarMenu>
  );
}

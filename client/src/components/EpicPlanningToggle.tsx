import { useState } from 'react';
import { api } from '../utils/api';
import { epicPlanningOn, showEpicPlanningToggle } from '@shared/utils/epicPlanning';

/**
 * Planning toggle for Epic mode. On means this session is scoping. Off starts
 * the linked epic in this same session.
 */
export default function EpicPlanningToggle({
  session,
  projectId,
  orchestratedEpics,
  disabled = false,
  onSession,
  onError,
}: {
  session: any;
  projectId?: string | null;
  /** Only projects with orchestrated epics can run an epic from this chat. */
  orchestratedEpics: boolean;
  disabled?: boolean;
  onSession?: (session: any) => void;
  /** Required: a failed transition must be shown to the person who clicked. */
  onError: (message: string) => void;
}) {
  const [pending, setPending] = useState(false);
  if (!showEpicPlanningToggle(session, orchestratedEpics)) return null;

  const on = epicPlanningOn(session);

  async function toggle() {
    if (pending || disabled) return;
    const epicId = session?.linked_epic_id;
    if (!on && !epicId) return;
    if (!epicId || !projectId) {
      onError('Link an epic before turning planning off.');
      return;
    }
    setPending(true);
    try {
      const result = await api.setEpicSessionPlanning(projectId, epicId, {
        sessionId: session.id,
        planning: !on,
      });
      if (result?.session) onSession?.(result.session);
    } catch (err: any) {
      onError(err?.message || 'Failed to update planning');
    } finally {
      setPending(false);
    }
  }

  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label="Planning"
      title={
        on
          ? 'Planning is on. This session is scoping the epic. Turn it off to start the epic here.'
          : 'Planning is off. This session stays in Epic mode and manages the epic. Turn it on to go back to scoping.'
      }
      disabled={disabled || pending}
      data-testid="epic-planning-toggle"
      onClick={() => void toggle()}
      className={`inline-flex items-center gap-1.5 text-xs font-medium px-2.5 py-1.5 rounded-lg border disabled:opacity-60 ${
        on
          ? 'border-cyan-500/40 bg-cyan-500/15 text-cyan-200'
          : 'border-slate-700/70 bg-slate-900/50 text-slate-400'
      }`}
    >
      <span
        className={`h-3.5 w-6 rounded-full p-0.5 transition-colors ${on ? 'bg-cyan-400' : 'bg-slate-600'}`}
      >
        <span
          className={`block h-2.5 w-2.5 rounded-full bg-white transition-transform ${on ? 'translate-x-2.5' : ''}`}
        />
      </span>
      Planning
    </button>
  );
}

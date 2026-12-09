import { useEffect, useState, type ReactNode } from 'react';
import { Plus } from 'lucide-react';
import { createUseSessionRunSections } from '@shared/hooks/useSessionRunSections';
import {
  sessionRunSections,
  type SectionSession,
  type SessionRunSection,
  type SectionCreateOptions,
} from '@shared/utils/sessionRunSections';
import { api } from '../utils/api';
import { clientMachineId } from '../utils/clientMachine';
import { isDesktopLocalUi } from '../utils/codeMode';

const useSessionRunSections = createUseSessionRunSections({ useState, useEffect });

export interface AgentRunSections {
  sections: SessionRunSection[];
  /** Starts a session for this agent in its first section (the default place). */
  createDefault: () => void;
  /**
   * The agent's Cloud / Local / machine sections, each with a + that starts a
   * session for this agent there. `visible` hides sections (for example empty
   * ones while the agent shows actionable sessions only).
   */
  render: (
    renderSessions: (section: SessionRunSection) => ReactNode,
    visible?: (section: SessionRunSection) => boolean,
  ) => ReactNode;
}

/**
 * Loads a project's connected machines once, then lets each
 * agent row lay out its own sessions by run location underneath it.
 */
export default function ProjectSessionSections({
  project,
  scopeKey,
  refreshKey,
  onNewSession,
  children,
}: {
  project: { id: string; remoteLink?: { gateway?: boolean } };
  scopeKey: string;
  refreshKey?: unknown;
  onNewSession: (agentId: string, options?: SectionCreateOptions) => unknown;
  children: (
    forAgent: (agentId: string, sessions: SectionSession[]) => AgentRunSections,
  ) => ReactNode;
}) {
  const localOnly = isDesktopLocalUi() && !project.remoteLink?.gateway;
  const data = useSessionRunSections(api, project.id, localOnly, scopeKey, refreshKey);
  const [error, setError] = useState<{ agentId: string; message: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const machineId = clientMachineId();

  const forAgent = (agentId: string, sessions: SectionSession[]): AgentRunSections => {
    const sections = sessionRunSections({
      ...data,
      sessions,
      localOnly,
      clientMachineId: machineId,
    });
    const create = async (section: SessionRunSection) => {
      if (busy) return;
      if (section.blockedReason) {
        setError({ agentId, message: section.blockedReason });
        return;
      }
      setBusy(true);
      setError(null);
      try {
        if (section.createOptions.runner) await onNewSession(agentId, section.createOptions);
        else await onNewSession(agentId);
      } catch (err) {
        setError({
          agentId,
          message: err instanceof Error ? err.message : 'Could not create session.',
        });
      } finally {
        setBusy(false);
      }
    };
    return {
      sections,
      createDefault: () => {
        if (sections[0]) void create(sections[0]);
      },
      render: (renderSessions, visible) => (
        <>
          {error?.agentId === agentId && (
            <p role="alert" className="px-2 text-xs text-amber-400">
              {error.message}
            </p>
          )}
          {sections
            .filter((section) => !visible || visible(section))
            .map((section) => (
              <section
                key={section.key}
                aria-label={section.label}
                data-testid={`session-section-${agentId}-${section.key}`}
              >
                <div className="flex items-center gap-2 px-2 pt-1 text-[11px] font-semibold uppercase tracking-wide text-gray-500">
                  <span className="flex-1 truncate">{section.label}</span>
                  <button
                    type="button"
                    disabled={busy}
                    aria-label={`New session in ${section.label}`}
                    title={section.blockedReason || `New session in ${section.label}`}
                    data-testid={`session-section-new-${agentId}-${section.key}`}
                    onClick={() => void create(section)}
                    className="p-1 rounded hover:bg-gray-800 hover:text-white disabled:opacity-40"
                  >
                    <Plus size={12} />
                  </button>
                </div>
                {section.blockedReason && (
                  <p className="px-2 pb-1 text-[11px] text-gray-500">{section.blockedReason}</p>
                )}
                {renderSessions(section)}
              </section>
            ))}
        </>
      ),
    };
  };

  return <>{children(forAgent)}</>;
}

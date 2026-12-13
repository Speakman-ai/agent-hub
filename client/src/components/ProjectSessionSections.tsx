import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Plus, Unplug } from 'lucide-react';
import { createUseSessionRunSections } from '@shared/hooks/useSessionRunSections';
import {
  defaultSessionPlace,
  hubUnavailableReason,
  sessionRunSections,
  type SectionLocalAgent,
  type SectionSession,
  type SessionRunSection,
  type SectionCreateOptions,
} from '@shared/utils/sessionRunSections';
import { api } from '../utils/api';
import { clientMachineId } from '../utils/clientMachine';
import { isDesktopLocalUi } from '../utils/codeMode';
import { isLinkedDesktopProject } from '../utils/linkedAgents';
import { hubGatewayState, subscribeHubGatewayStatus } from '../utils/hubGatewayStatus';

const useSessionRunSections = createUseSessionRunSections({ useState, useEffect });

/** How a linked desktop project lays out one agent row. */
export interface AgentRowLocal {
  /** The project's own agent matching this Hub agent: its sessions go in the row's Local section. */
  localAgent?: SectionLocalAgent<SectionSession> | null;
  /** A local agent with no Hub counterpart: its row has only a Local section. */
  localOnly?: boolean;
}

export interface AgentRunSections {
  sections: SessionRunSection[];
  /**
   * Starts a session for this agent in its default place: the first section,
   * or in a linked desktop project the Local section while the Hub is offline
   * or signed out.
   */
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
    forAgent: (
      agentId: string,
      sessions: SectionSession[],
      row?: AgentRowLocal,
    ) => AgentRunSections,
  ) => ReactNode;
}) {
  const linkedDesktop = isLinkedDesktopProject(project);
  const localOnly = isDesktopLocalUi() && !project.remoteLink?.gateway;
  // A linked desktop project shows only Hub and Local, so it never needs the machine list.
  const data = useSessionRunSections(
    api,
    project.id,
    localOnly || linkedDesktop,
    scopeKey,
    refreshKey,
  );
  const hubState = useSyncExternalStore(subscribeHubGatewayStatus, () =>
    linkedDesktop ? hubGatewayState(project.id) : null,
  );
  const hubUnavailable = hubUnavailableReason(hubState?.status, hubState?.hub);
  const [error, setError] = useState<{ agentId: string; message: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const machineId = clientMachineId();

  const forAgent = (
    agentId: string,
    sessions: SectionSession[],
    row: AgentRowLocal = {},
  ): AgentRunSections => {
    const sections = sessionRunSections({
      ...data,
      sessions,
      localOnly: localOnly || (linkedDesktop && !!row.localOnly),
      clientMachineId: machineId,
      linkedDesktop,
      localAgent: linkedDesktop ? row.localAgent : null,
      hubUnavailable,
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
        const { agentId: owner, ...options } = section.createOptions;
        if (options.runner || options.place) await onNewSession(owner ?? agentId, options);
        else await onNewSession(owner ?? agentId);
      } catch (err) {
        setError({
          agentId,
          message: err instanceof Error ? err.message : 'Could not create session.',
        });
      } finally {
        setBusy(false);
      }
    };
    const detach = async (section: SessionRunSection) => {
      const machine = section.detachMachineId;
      if (busy || !machine) return;
      const moved = section.sessions.length
        ? ` Its ${section.sessions.length === 1 ? 'session stays and moves' : `${section.sessions.length} sessions stay and move`} under ${sections[0]?.label ?? 'Cloud'}.`
        : '';
      if (
        !window.confirm(
          `Detach ${section.label} from this project?${moved} It comes back if it connects with a folder linked to this project.`,
        )
      ) {
        return;
      }
      setBusy(true);
      setError(null);
      try {
        await data.detach(machine);
      } catch (err) {
        setError({
          agentId,
          message: err instanceof Error ? err.message : 'Could not detach the machine.',
        });
      } finally {
        setBusy(false);
      }
    };
    return {
      sections,
      createDefault: () => {
        const preferLocal = linkedDesktop && defaultSessionPlace(hubState?.status) === 'local';
        const section = (preferLocal && sections.find((s) => s.key === 'local')) || sections[0];
        if (section) void create(section);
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
                  {section.detachMachineId && (
                    <button
                      type="button"
                      disabled={busy}
                      aria-label={`Detach ${section.label} from this project`}
                      title={`Detach ${section.label} from this project`}
                      data-testid={`session-section-detach-${agentId}-${section.key}`}
                      onClick={() => void detach(section)}
                      className="p-1 rounded hover:bg-gray-800 hover:text-white disabled:opacity-40"
                    >
                      <Unplug size={12} />
                    </button>
                  )}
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

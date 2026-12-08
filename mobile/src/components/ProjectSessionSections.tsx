import React, { useEffect, useState, type ReactNode } from 'react';
import { View, Text, TouchableOpacity } from 'react-native';
import { createUseSessionRunSections } from '@shared/hooks/useSessionRunSections';
import {
  epicsForAgent,
  sessionRunSections,
  type SectionSession,
  type SessionRunSection,
  type SectionCreateOptions,
} from '@shared/utils/sessionRunSections';
import { api } from '../utils/api';
import { colors } from '../theme/colors';

const useSessionRunSections = createUseSessionRunSections({ useState, useEffect });

export interface AgentRunSections {
  sections: SessionRunSection[];
  /** Starts a session for this agent in its first section (the default place). */
  createDefault: () => void;
  /** The agent's Cloud and machine sections, each with a + for this agent there. */
  render: (
    renderSessions: (section: SessionRunSection) => ReactNode,
    visible?: (section: SessionRunSection) => boolean,
  ) => ReactNode;
}

/**
 * Loads a project's connected machines and running epics once, then lets each
 * agent row lay out its own sessions by run location underneath it.
 */
export default function ProjectSessionSections({
  projectId,
  agentIds,
  fallbackAgentId,
  scopeKey,
  refreshKey,
  onNewSession,
  onOpenEpic,
  children,
}: {
  projectId: string;
  agentIds: string[];
  /** Agent that lists epics whose manager is not one of `agentIds`. */
  fallbackAgentId?: string | null;
  scopeKey: string;
  refreshKey?: unknown;
  onNewSession: (agentId: string, options?: SectionCreateOptions) => unknown;
  onOpenEpic: (id: string) => void;
  children: (
    forAgent: (agentId: string, sessions: SectionSession[]) => AgentRunSections,
  ) => ReactNode;
}) {
  const data = useSessionRunSections(api, projectId, false, scopeKey, refreshKey);
  const [error, setError] = useState<{ agentId: string; message: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const forAgent = (agentId: string, sessions: SectionSession[]): AgentRunSections => {
    const sections = sessionRunSections({
      ...data,
      epics: epicsForAgent(data.epics, agentId, agentIds, fallbackAgentId),
      sessions,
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
            <Text
              accessibilityRole="alert"
              style={{ color: colors.amber400, paddingHorizontal: 12 }}
            >
              {error.message}
            </Text>
          )}
          {sections
            .filter((section) => !visible || visible(section))
            .map((section) => (
              <View key={section.key} testID={`session-section-${agentId}-${section.key}`}>
                <View style={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: 12 }}>
                  <Text style={{ flex: 1, fontSize: 11, color: colors.gray500 }}>
                    {section.label}
                  </Text>
                  <TouchableOpacity
                    disabled={busy}
                    accessibilityRole="button"
                    accessibilityLabel={`New session in ${section.label}`}
                    onPress={() => void create(section)}
                    style={{ padding: 10 }}
                  >
                    <Text style={{ color: colors.gray400 }}>+</Text>
                  </TouchableOpacity>
                </View>
                {section.blockedReason && (
                  <Text style={{ paddingHorizontal: 12, fontSize: 11, color: colors.gray500 }}>
                    {section.blockedReason}
                  </Text>
                )}
                {section.epics.map((epic) => (
                  <TouchableOpacity
                    key={epic.id}
                    accessibilityRole="button"
                    onPress={() => onOpenEpic(epic.id)}
                    style={{ paddingHorizontal: 12, paddingVertical: 6 }}
                  >
                    <Text style={{ color: colors.gray400 }}>{epic.name}</Text>
                    {epic.run_target_wait && (
                      <Text style={{ color: colors.amber400, fontSize: 11 }}>
                        {epic.run_target_wait}
                      </Text>
                    )}
                  </TouchableOpacity>
                ))}
                {renderSessions(section)}
              </View>
            ))}
        </>
      ),
    };
  };

  return <>{children(forAgent)}</>;
}

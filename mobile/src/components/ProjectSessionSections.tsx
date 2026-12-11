import React, { useEffect, useState, type ReactNode } from 'react';
import { Alert, View, Text, TouchableOpacity } from 'react-native';
import { createUseSessionRunSections } from '@shared/hooks/useSessionRunSections';
import {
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
 * Loads a project's connected machines once, then lets each
 * agent row lay out its own sessions by run location underneath it.
 */
export default function ProjectSessionSections({
  projectId,
  scopeKey,
  refreshKey,
  onNewSession,
  children,
}: {
  projectId: string;
  scopeKey: string;
  refreshKey?: unknown;
  onNewSession: (agentId: string, options?: SectionCreateOptions) => unknown;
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
    const detach = (section: SessionRunSection) => {
      const machine = section.detachMachineId;
      if (busy || !machine) return;
      const count = section.sessions.length;
      const moved = count
        ? ` Its ${count === 1 ? 'session stays and moves' : `${count} sessions stay and move`} under Cloud.`
        : '';
      Alert.alert(
        `Detach ${section.label}?`,
        `Remove it from this project.${moved} It comes back if it connects with a folder linked to this project.`,
        [
          { text: 'Cancel', style: 'cancel' },
          {
            text: 'Detach',
            style: 'destructive',
            onPress: () => {
              setBusy(true);
              setError(null);
              data
                .detach(machine)
                .catch((err: unknown) =>
                  setError({
                    agentId,
                    message: err instanceof Error ? err.message : 'Could not detach the machine.',
                  }),
                )
                .finally(() => setBusy(false));
            },
          },
        ],
      );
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
                  {section.detachMachineId && (
                    <TouchableOpacity
                      disabled={busy}
                      accessibilityRole="button"
                      accessibilityLabel={`Detach ${section.label} from this project`}
                      testID={`session-section-detach-${agentId}-${section.key}`}
                      onPress={() => detach(section)}
                      style={{ padding: 10 }}
                    >
                      <Text style={{ color: colors.gray400, fontSize: 11 }}>Detach</Text>
                    </TouchableOpacity>
                  )}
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
                {renderSessions(section)}
              </View>
            ))}
        </>
      ),
    };
  };

  return <>{children(forAgent)}</>;
}

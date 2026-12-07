import React, { useEffect, useState, type ReactNode } from 'react';
import { View, Text, TouchableOpacity } from 'react-native';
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

export default function ProjectSessionSections({
  projectId,
  sessions,
  scopeKey,
  refreshKey,
  agentId,
  onNewSession,
  onOpenEpic,
  children,
}: {
  projectId: string;
  sessions: SectionSession[];
  scopeKey: string;
  refreshKey?: unknown;
  agentId?: string;
  onNewSession: (agentId: string, options?: SectionCreateOptions) => unknown;
  onOpenEpic: (id: string) => void;
  children: (
    section: SessionRunSection,
    first: boolean,
    create: (agentId: string) => void,
  ) => ReactNode;
}) {
  const data = useSessionRunSections(api, projectId, false, scopeKey, refreshKey);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const sections = sessionRunSections({ ...data, sessions });
  return (
    <>
      {error && (
        <Text accessibilityRole="alert" style={{ color: colors.amber400, paddingHorizontal: 12 }}>
          {error}
        </Text>
      )}
      {sections.map((section, index) => {
        const create = async (id: string) => {
          if (busy) return;
          if (section.blockedReason) {
            setError(section.blockedReason);
            return;
          }
          setBusy(true);
          setError(null);
          try {
            if (section.createOptions.runner) await onNewSession(id, section.createOptions);
            else await onNewSession(id);
          } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not create session.');
          } finally {
            setBusy(false);
          }
        };
        return (
          <View key={section.key} testID={`session-section-${projectId}-${section.key}`}>
            <View style={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: 12 }}>
              <Text style={{ flex: 1, fontSize: 12, color: colors.gray400 }}>{section.label}</Text>
              {agentId && (
                <TouchableOpacity
                  disabled={busy}
                  accessibilityRole="button"
                  accessibilityLabel={`New session in ${section.label}`}
                  onPress={() => void create(agentId)}
                  style={{ padding: 10 }}
                >
                  <Text style={{ color: colors.gray400 }}>+</Text>
                </TouchableOpacity>
              )}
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
            {children(section, index === 0, (id) => void create(id))}
          </View>
        );
      })}
    </>
  );
}

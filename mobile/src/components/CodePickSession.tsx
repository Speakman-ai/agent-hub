import React, { useEffect, useMemo, useState } from 'react';
import { FlatList, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useApp } from '../context/AppContext';
import { colors } from '../theme/colors';
import { api } from '../utils/api';
import { mergeProjectSessions, openProjectSession, projectAgents } from '../utils/projectViewNav';
import { sessionChangesParams } from './ProjectViewTabs';

/** Code with no session selected: every agent's sessions in the project, newest first. */
export default function CodePickSession({
  navigation,
  projectId,
}: {
  navigation: any;
  projectId?: string | null;
}) {
  const app = useApp();
  const { projects, agents, activeAgent, activeAgentId, sessions } = app;
  const project =
    (projects || []).find((p: any) => p.id === (projectId ?? activeAgent?.projectId)) ?? null;
  const agentIds = projectAgents(agents, project?.id)
    .map((a: any) => a.id)
    .join(',');
  const [loaded, setLoaded] = useState<Record<string, any[]>>({});
  useEffect(() => {
    let live = true;
    setLoaded({});
    for (const agentId of agentIds ? agentIds.split(',') : []) {
      api
        .getSessions(agentId)
        .then((rows: any) => {
          if (live) setLoaded((prev) => ({ ...prev, [agentId]: Array.isArray(rows) ? rows : [] }));
        })
        .catch(() => undefined);
    }
    return () => {
      live = false;
    };
  }, [agentIds]);
  const rows = useMemo(() => {
    const lists = { ...loaded };
    // The active agent's live list is fresher than a one-off fetch.
    if (activeAgentId && agentIds.split(',').includes(activeAgentId))
      lists[activeAgentId] = sessions || [];
    return mergeProjectSessions(lists);
  }, [loaded, sessions, activeAgentId, agentIds]);
  return (
    <View style={styles.container} testID="code-pick-session">
      <Text style={styles.title}>Pick a session</Text>
      <Text style={styles.desc}>
        Code shows the files a session changed{project ? ` in ${project.name}` : ''}.
      </Text>
      <FlatList
        data={rows}
        keyExtractor={(item: any) => item.id}
        ListEmptyComponent={
          <Text style={styles.empty}>
            No sessions here yet. Open the sidebar to pick an agent and start one.
          </Text>
        }
        renderItem={({ item }: any) => (
          <TouchableOpacity
            testID={`code-pick-${item.id}`}
            style={styles.row}
            onPress={() => {
              openProjectSession(app, item);
              navigation.navigate('SessionChanges', sessionChangesParams(item, project));
            }}
          >
            <Text style={styles.rowText} numberOfLines={1}>
              {item.name || 'Untitled session'}
            </Text>
          </TouchableOpacity>
        )}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, padding: 16 },
  title: { fontSize: 17, fontWeight: '600', color: colors.white },
  desc: { fontSize: 13, color: colors.gray400, marginTop: 4, marginBottom: 12 },
  empty: { fontSize: 13, color: colors.gray500, paddingVertical: 12 },
  row: {
    paddingVertical: 12,
    borderBottomWidth: 1,
    borderBottomColor: colors.gray800,
  },
  rowText: { fontSize: 14, color: colors.gray200 },
});

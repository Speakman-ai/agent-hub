import React, { useContext, useState } from 'react';
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { PROJECT_VIEWS, type ProjectView } from '@shared/utils/projectDestinations';
import { useApp } from '../context/AppContext';
import { SidebarContext } from '../context/SidebarContext';
import { colors } from '../theme/colors';
import { projectNavGroups } from '../utils/projectMenu';
import { activateProjectChat } from '../utils/projectViewNav';
import HubIcon from './HubIcon';
import AppIcon from './AppIcon';

/** Params SessionChanges needs to show one session's changes. */
export function sessionChangesParams(session: any, project: any) {
  return {
    sessionId: session.id,
    sessionName: session.name || '',
    projectId: project?.id || null,
    cardId: session.card_id ?? null,
    hosted: project?.gitHost === 'agenthub',
    session,
  };
}

/**
 * Where each tab goes. Chat and Code act on the selected session when it
 * belongs to the project; Code with none opens the pick-a-session state.
 */
export function projectViewTarget(
  view: ProjectView,
  project: any,
  session: any | null,
): { screen: string; params?: Record<string, unknown> } {
  if (view === 'chat') return { screen: 'Chat' };
  if (view === 'code')
    return session
      ? { screen: 'SessionChanges', params: sessionChangesParams(session, project) }
      : { screen: 'SessionChanges', params: { projectId: project?.id || null } };
  if (view === 'epics') return { screen: 'Epics', params: { projectId: project?.id, project } };
  return { screen: 'Kanban', params: { projectId: project?.id, project } };
}

/**
 * Chat | Code | Board | Epics | More for the project on screen. More lists every other
 * project page, under the same rules as the web top bar.
 */
export default function ProjectViewTabs({
  navigation,
  active,
  projectId,
  menu = true,
}: {
  navigation: any;
  active: ProjectView | null;
  /** Defaults to the active agent's project. */
  projectId?: string | null;
  /** Shows the button that opens the drawer; off where the screen has its own. */
  menu?: boolean;
}) {
  const app = useApp();
  const { openSidebar } = useContext(SidebarContext);
  const { projects, agents, activeAgent, sessions, activeSessionId } = app;
  const [moreOpen, setMoreOpen] = useState(false);
  const project =
    (projects || []).find((p: any) => p.id === (projectId ?? activeAgent?.projectId)) ?? null;
  if (!project) return null;
  const projectAgents = (agents || []).filter((a: any) => a.projectId === project.id);
  const session =
    activeAgent?.projectId === project.id
      ? ((sessions || []).find((s: any) => s.id === activeSessionId) ?? null)
      : null;
  const groups = projectNavGroups(project, projectAgents, { omit: ['board', 'epics'] });
  const open = (view: ProjectView) => {
    // Chat opens this project's conversation, not the active agent's in another
    // project. Without an agent to chat with, its Agents page, as on the web.
    if (view === 'chat' && !activateProjectChat(app, project.id)) {
      navigation.navigate('ProjectAgents', { projectId: project.id, project });
      return;
    }
    const target = projectViewTarget(view, project, session);
    navigation.navigate(target.screen, target.params);
  };
  return (
    <View style={styles.bar} testID="project-view-tabs">
      {menu && (
        <TouchableOpacity
          testID="project-view-menu"
          accessibilityRole="button"
          accessibilityLabel="Open the sidebar"
          style={styles.menu}
          onPress={openSidebar}
        >
          <AppIcon name="menu" size={20} color={colors.gray400} />
        </TouchableOpacity>
      )}
      {PROJECT_VIEWS.map(({ id, label }) => (
        <TouchableOpacity
          key={id}
          testID={`project-view-tab-${id}`}
          accessibilityRole="tab"
          accessibilityState={{ selected: active === id }}
          style={[styles.tab, active === id && styles.tabActive]}
          onPress={() => open(id)}
        >
          <Text style={[styles.tabText, active === id && styles.tabTextActive]}>{label}</Text>
        </TouchableOpacity>
      ))}
      <TouchableOpacity
        testID="project-view-tab-more"
        accessibilityRole="tab"
        accessibilityState={{ selected: active === null }}
        style={[styles.tab, active === null && styles.tabActive]}
        onPress={() => setMoreOpen(true)}
      >
        <Text style={[styles.tabText, active === null && styles.tabTextActive]}>More</Text>
      </TouchableOpacity>
      <Modal
        visible={moreOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setMoreOpen(false)}
      >
        <Pressable style={styles.backdrop} onPress={() => setMoreOpen(false)}>
          <Pressable style={styles.sheet} testID="project-view-more-sheet">
            <Text style={styles.sheetTitle} numberOfLines={1}>
              {project.name}
            </Text>
            <ScrollView>
              {groups.map((group: any) => (
                <View key={group.key}>
                  <Text style={styles.groupLabel}>{group.label}</Text>
                  {group.entries.map((entry: any) => (
                    <TouchableOpacity
                      key={entry.key}
                      testID={`project-view-more-${entry.key}`}
                      style={styles.entry}
                      onPress={() => {
                        setMoreOpen(false);
                        navigation.navigate(entry.screen, { projectId: project.id, project });
                      }}
                    >
                      <HubIcon name={entry.icon} size={15} color={colors.gray400} />
                      <Text style={styles.entryText}>{entry.label}</Text>
                    </TouchableOpacity>
                  ))}
                </View>
              ))}
            </ScrollView>
          </Pressable>
        </Pressable>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    flexDirection: 'row',
    borderBottomWidth: 1,
    borderBottomColor: colors.gray800,
    backgroundColor: colors.gray950,
  },
  menu: { paddingHorizontal: 12, justifyContent: 'center' },
  tab: {
    flex: 1,
    alignItems: 'center',
    paddingVertical: 9,
    borderBottomWidth: 2,
    borderBottomColor: 'transparent',
  },
  tabActive: { borderBottomColor: colors.sky300 },
  tabText: { fontSize: 13, color: colors.gray400 },
  tabTextActive: { color: colors.white, fontWeight: '600' },
  backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.5)', justifyContent: 'flex-end' },
  sheet: {
    maxHeight: '75%',
    backgroundColor: colors.gray900,
    borderTopLeftRadius: 12,
    borderTopRightRadius: 12,
    paddingTop: 12,
    paddingBottom: 24,
  },
  sheetTitle: {
    fontSize: 15,
    fontWeight: '600',
    color: colors.white,
    paddingHorizontal: 16,
    paddingBottom: 6,
  },
  groupLabel: {
    fontSize: 11,
    fontWeight: '600',
    color: colors.gray500,
    textTransform: 'uppercase',
    paddingHorizontal: 16,
    paddingTop: 10,
    paddingBottom: 2,
  },
  entry: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 16,
    paddingVertical: 10,
  },
  entryText: { fontSize: 14, color: colors.gray200 },
});

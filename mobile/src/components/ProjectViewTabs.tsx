import React, { useContext } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { PROJECT_VIEWS, type ProjectView } from '@shared/utils/projectDestinations';
import { useApp } from '../context/AppContext';
import { SidebarContext } from '../context/SidebarContext';
import { colors } from '../theme/colors';
import { activateProjectChat } from '../utils/projectViewNav';
import AppIcon from './AppIcon';
import ProjectAutonomyBar from './ProjectAutonomyBar';
import { repositoryTabs } from '@shared/utils/projectDestinations';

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
  if (view === 'repo') {
    const [first] = repositoryTabs(project);
    const screen =
      first === 'code' ? 'Repository' : first === 'pulls' ? 'PullRequests' : 'Deployments';
    return { screen, params: { projectId: project?.id, project } };
  }
  return { screen: 'Kanban', params: { projectId: project?.id, project } };
}

/**
 * Hub | Chat | Code | Board | Repository for the project on screen, as on the web
 * top bar. Every other project page is in the drawer.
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
  const { projects, activeAgent, sessions, activeSessionId, refreshProjects } = app;
  const project =
    (projects || []).find((p: any) => p.id === (projectId ?? activeAgent?.projectId)) ?? null;
  if (!project) return null;
  const session =
    activeAgent?.projectId === project.id
      ? ((sessions || []).find((s: any) => s.id === activeSessionId) ?? null)
      : null;
  const hasRepo = repositoryTabs(project).length > 0;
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
    <>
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
        <TouchableOpacity
          testID="project-view-tab-hub"
          accessibilityRole="tab"
          accessibilityState={{ selected: false }}
          style={styles.tab}
          onPress={() => navigation.navigate('Hub')}
        >
          <Text style={styles.tabText}>Hub</Text>
        </TouchableOpacity>
        {PROJECT_VIEWS.map(({ id, label }) => (
          <TouchableOpacity
            key={id}
            testID={`project-view-tab-${id}`}
            accessibilityRole="tab"
            accessibilityState={{ selected: active === id, disabled: id === 'repo' && !hasRepo }}
            disabled={id === 'repo' && !hasRepo}
            style={[styles.tab, active === id && styles.tabActive]}
            onPress={() => open(id)}
          >
            <Text style={[styles.tabText, active === id && styles.tabTextActive]}>{label}</Text>
          </TouchableOpacity>
        ))}
      </View>
      {project.autonomy ? (
        <ProjectAutonomyBar
          project={project}
          revision={projects}
          onProjectsChange={refreshProjects}
          onOpenSettings={() =>
            navigation.navigate('ProjectSettings', { projectId: project.id, project })
          }
        />
      ) : null}
    </>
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
});

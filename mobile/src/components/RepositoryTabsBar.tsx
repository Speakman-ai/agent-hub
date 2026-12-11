import React from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { repositoryTabs, type RepositoryTab } from '@shared/utils/projectDestinations';
import { colors } from '../theme/colors';
import ProjectViewTabs from './ProjectViewTabs';

const TAB_LABELS: Record<RepositoryTab, string> = {
  code: 'Code',
  pulls: 'Pull requests',
  deployments: 'Deployments',
};

const TAB_SCREENS: Record<RepositoryTab, string> = {
  code: 'Repository',
  pulls: 'PullRequests',
  deployments: 'Deployments',
};

/**
 * The project view switch with Repository marked, then the tabs this project's
 * Repository has (Code, Pull requests, Deployments), as on the web.
 */
export default function RepositoryTabsBar({
  navigation,
  project,
  active,
  menu = true,
}: {
  navigation: any;
  project: any;
  active: RepositoryTab;
  /** Off where the screen has its own drawer button. */
  menu?: boolean;
}) {
  const tabs = repositoryTabs(project);
  return (
    <>
      <ProjectViewTabs
        navigation={navigation}
        active="repo"
        projectId={project?.id ?? null}
        menu={menu}
      />
      {tabs.length > 1 && (
        <View style={styles.bar} testID="repository-tabs">
          {tabs.map((tab) => (
            <TouchableOpacity
              key={tab}
              testID={`repository-tab-${tab}`}
              accessibilityRole="tab"
              accessibilityState={{ selected: active === tab }}
              style={[styles.tab, active === tab && styles.tabActive]}
              onPress={() => {
                if (tab !== active)
                  navigation.navigate(TAB_SCREENS[tab], { projectId: project?.id, project });
              }}
            >
              <Text style={[styles.tabText, active === tab && styles.tabTextActive]}>
                {TAB_LABELS[tab]}
              </Text>
            </TouchableOpacity>
          ))}
        </View>
      )}
    </>
  );
}

const styles = StyleSheet.create({
  bar: {
    flexDirection: 'row',
    borderBottomWidth: 1,
    borderBottomColor: colors.gray800,
    paddingHorizontal: 8,
  },
  tab: {
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderBottomWidth: 2,
    borderBottomColor: 'transparent',
  },
  tabActive: { borderBottomColor: colors.sky300 },
  tabText: { fontSize: 13, color: colors.gray400 },
  tabTextActive: { color: colors.white, fontWeight: '600' },
});

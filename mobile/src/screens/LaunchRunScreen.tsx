import React from 'react';
import { ScrollView, StyleSheet } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { LAUNCH_VIEW_COPY } from '@shared/utils/launchRunView';
import LaunchRunView from '../components/LaunchRunView';
import ProjectScreenHeader from '../components/ProjectScreenHeader';
import { useApp } from '../context/AppContext';
import { colors } from '../theme/colors';

/** The Launch entry of a project that has a launch. Shows nothing for any other. */
export default function LaunchRunScreen({ route, navigation }: any) {
  const { projectId, project: routeProject } = route.params || {};
  const { projects } = useApp();
  const project = projects?.find((p: any) => p.id === projectId) || routeProject;
  if (!project?.hasLaunch) return null;
  return (
    <SafeAreaView style={styles.container} edges={['top']}>
      <ProjectScreenHeader
        title={LAUNCH_VIEW_COPY.title}
        project={project}
        onBack={() => navigation.goBack()}
      />
      <ScrollView contentContainerStyle={styles.content} testID="launch-run-screen">
        <LaunchRunView key={project.id} project={project} navigation={navigation} />
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.gray950 },
  content: { padding: 16, paddingBottom: 32 },
});

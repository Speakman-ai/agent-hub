import React, { useState, useEffect, useCallback } from 'react';
import {
  View,
  Text,
  ScrollView,
  TextInput,
  TouchableOpacity,
  StyleSheet,
  Alert,
  ActivityIndicator,
  Switch,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useApp } from '../context/AppContext';
import { api } from '../utils/api';
import { colors } from '../theme/colors';
import ProjectScreenHeader from '../components/ProjectScreenHeader';
import ProjectDefaultAutomationSection from '../components/settings/ProjectDefaultAutomationSection';
import ProductOwnerSection from '../components/settings/ProductOwnerSection';
import ProjectAutonomySection from '../components/settings/ProjectAutonomySection';
import ProductionDomainSection from '../components/settings/ProductionDomainSection';
import ProjectBillingSettings from '../components/settings/ProjectBillingSettings';
import ProductionEmailSection from '../components/settings/ProductionEmailSection';
import ProjectGoalsSection from '../components/settings/ProjectGoalsSection';
import ProjectSetupStatus from '../components/settings/ProjectSetupStatus';
import ProductionDatabaseSection from '../components/settings/ProductionDatabaseSection';
import ProjectEmailLogoSection from '../components/settings/ProjectEmailLogoSection';
import PrePushHookSection from '../components/settings/PrePushHookSection';
import ReflectorSection from '../components/settings/ReflectorSection';
import FindingCheckThresholdSection from '../components/settings/FindingCheckThresholdSection';
import FeatureMapSection from '../components/settings/FeatureMapSection';
import RulesSettingsSection from '../components/RulesSettingsSection';
import { SIGNAL_SETTINGS_COPY } from '@shared/utils/signalSettingsForm';
import { proposeAgentIdFor } from '@shared/utils/projectRules';
const PROJECT_COLORS = [
  '#6366f1',
  '#ef4444',
  '#f59e0b',
  '#10b981',
  '#3b82f6',
  '#8b5cf6',
  '#ec4899',
  '#14b8a6',
];
export default function ProjectSettingsScreen({ route, navigation }: any) {
  const { projectId, project: routeProject } = route.params || {};
  const { projects, refreshProjects, setActiveAgentId, setActiveSessionId } = useApp();
  const project = projects?.find((p: any) => p.id === projectId) || routeProject;
  const [name, setName] = useState(project?.name || '');
  const [color, setColor] = useState(project?.color || '#6366f1');
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  useEffect(() => {
    if (!project) return;
    setName(project.name || '');
    setColor(project.color || '#6366f1');
  }, [project?.id, project?.name, project?.color]);
  const saveField = useCallback(
    async (patch: any) => {
      if (!projectId) return;
      setSaving(true);
      try {
        await api.updateProject(projectId, patch);
        await refreshProjects?.();
      } catch (err: any) {
        Alert.alert('Error', err?.message || 'Failed to save');
      } finally {
        setSaving(false);
      }
    },
    [projectId, refreshProjects],
  );
  const handleSaveName = async () => {
    const trimmed = name.trim();
    if (!trimmed || trimmed === project?.name) return;
    await saveField({ name: trimmed });
  };
  const handleColorChange = async (nextColor: any) => {
    setColor(nextColor);
    if (nextColor !== project?.color) await saveField({ color: nextColor });
  };
  const handleDelete = async () => {
    if (!confirmDelete) {
      setConfirmDelete(true);
      setTimeout(() => setConfirmDelete(false), 4000);
      return;
    }
    try {
      await api.deleteProject(projectId);
      await refreshProjects?.();
      navigation.navigate('Chat');
    } catch (err: any) {
      Alert.alert('Delete failed', err?.message || 'Could not delete project');
    } finally {
      setConfirmDelete(false);
    }
  };
  if (!project) {
    return (
      <SafeAreaView style={styles.screen} edges={['top']}>
        <ProjectScreenHeader title="Project Configuration" onBack={() => navigation.goBack()} />
        <Text style={styles.emptyText}>Project not found.</Text>
      </SafeAreaView>
    );
  }
  const openStartedSession = (session: { id: string; agent_id: string }) => {
    setActiveAgentId(session.agent_id);
    setActiveSessionId(session.id);
    navigation.navigate('Chat');
  };
  const githubRepo = project.githubRepo || '';
  return (
    <SafeAreaView style={styles.screen} edges={['top']}>
      <ProjectScreenHeader
        title="Project Configuration"
        project={project}
        onBack={() => navigation.goBack()}
      />
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        {saving && (
          <ActivityIndicator size="small" color={colors.gray400} style={{ marginBottom: 8 }} />
        )}

        <Text style={styles.label}>Name</Text>
        <TextInput
          style={styles.input}
          value={name}
          onChangeText={setName}
          onBlur={handleSaveName}
          placeholder="Project name"
          placeholderTextColor={colors.gray600}
        />

        <Text style={styles.label}>Color</Text>
        <View style={styles.colorRow}>
          {PROJECT_COLORS.map((c: any) => (
            <TouchableOpacity
              key={c}
              style={[
                styles.colorBtn,
                { backgroundColor: c },
                color === c && styles.colorBtnActive,
              ]}
              onPress={() => handleColorChange(c)}
            />
          ))}
        </View>

        <Text style={styles.label}>GitHub repository</Text>
        <Text style={styles.readOnly}>{githubRepo ? githubRepo : 'No repo linked'}</Text>

        <TouchableOpacity
          style={styles.navRow}
          accessibilityRole="button"
          onPress={() => navigation.navigate('SignalsSettings', { projectId, project })}
          testID="project-settings-signals"
        >
          <View style={styles.toggleTextCol}>
            <Text style={styles.toggleTitle}>{SIGNAL_SETTINGS_COPY.title}</Text>
            <Text style={styles.toggleDesc}>{SIGNAL_SETTINGS_COPY.hint}</Text>
          </View>
          <Text style={styles.navArrow}>{'\u203A'}</Text>
        </TouchableOpacity>

        {project.autonomy ? (
          <ProjectAutonomySection
            project={project}
            revision={projects}
            onProjectsChange={refreshProjects}
          />
        ) : null}
        {project.autonomy ? (
          <ProductOwnerSection
            project={project}
            revision={projects}
            onProjectsChange={refreshProjects}
          />
        ) : null}
        {project.autonomy ? (
          <ProjectGoalsSection
            key={project.id}
            project={project}
            revision={projects}
            onSessionStarted={openStartedSession}
          />
        ) : null}
        {project.autonomy ? (
          <ProjectSetupStatus
            project={project}
            revision={projects}
            onSessionStarted={openStartedSession}
          />
        ) : null}
        {project.autonomy ? <ProductionDatabaseSection project={project} /> : null}
        {project.autonomy ? (
          <ProductionDomainSection key={project.id} project={project} revision={projects} />
        ) : null}
        {project.autonomy ? (
          <ProductionEmailSection key={project.id} project={project} revision={projects} />
        ) : null}
        {project.autonomy ? (
          <ProjectBillingSettings key={project.id} project={project} revision={projects} />
        ) : null}

        <View style={styles.toggleRow}>
          <View style={styles.toggleTextCol}>
            <Text style={styles.toggleTitle}>Feature request approval</Text>
            <Text style={styles.toggleDesc}>
              When on, submitted feature requests stay out of the support queue until an Admin
              approves them; customers can still vote on them. Off (default) sends them straight in.
            </Text>
          </View>
          <Switch
            testID={`project-voting-enabled-${projectId}`}
            value={!!project.voting?.enabled}
            disabled={saving}
            onValueChange={(next: boolean) => saveField({ voting: { enabled: next } })}
            trackColor={{ true: colors.emerald600, false: colors.gray600 }}
          />
        </View>

        {project.mode !== 'workflow' && (
          <View style={styles.toggleRow}>
            <View style={styles.toggleTextCol}>
              <Text style={styles.toggleTitle}>No Guardrails sessions</Text>
              <Text style={styles.toggleDesc}>
                Adds a No Guardrails mode to the session picker. In that mode the agent can push and
                open PRs on its own at any point, without Finalize review or checks. Meant for
                one-off builds and deploys. Off by default; requires the Admin role.
              </Text>
            </View>
            <Switch
              testID={`project-no-guardrails-enabled-${projectId}`}
              value={!!project.noGuardrails?.enabled}
              disabled={saving}
              onValueChange={(next: boolean) => saveField({ noGuardrails: { enabled: next } })}
              trackColor={{ true: colors.amber400, false: colors.gray600 }}
            />
          </View>
        )}

        <View style={styles.toggleRow}>
          <View style={styles.toggleTextCol}>
            <Text style={styles.toggleTitle}>Commit as my GitHub account</Text>
            <Text style={styles.toggleDesc}>
              Author session commits, and the commits the Hub merges them as, as the session
              owner&apos;s connected GitHub account (GitHub username and noreply email) instead of
              Agent Hub. Sessions whose owner has not connected GitHub keep the Agent Hub identity.
              Off by default.
            </Text>
          </View>
          <Switch
            testID={`project-commit-as-owner-${projectId}`}
            value={project.commitAsOwner?.enabled === true}
            disabled={saving}
            onValueChange={(next: boolean) => saveField({ commitAsOwner: { enabled: next } })}
            trackColor={{ true: colors.emerald600, false: colors.gray600 }}
          />
        </View>

        {project.mode !== 'workflow' && (
          <View style={styles.toggleRow}>
            <View style={styles.toggleTextCol}>
              <Text style={styles.toggleTitle}>Allow diff-only reviews</Text>
              <Text style={styles.toggleDesc}>
                When the Finalize reviewer cannot read the worktree, review the diff alone and mark
                the verdict diff-only. Off (default) fails the review step as an infrastructure
                problem instead.
              </Text>
            </View>
            <Switch
              testID={`project-allow-diff-only-${projectId}`}
              value={project.finalizeReview?.allowDiffOnly === true}
              disabled={saving}
              onValueChange={(next: boolean) =>
                saveField({ finalizeReview: { allowDiffOnly: next } })
              }
              trackColor={{ true: colors.amber400, false: colors.gray600 }}
            />
          </View>
        )}

        {project.mode !== 'workflow' && (
          <ReflectorSection project={project} saving={saving} saveField={saveField} />
        )}

        {project.mode !== 'workflow' && (
          <PrePushHookSection project={project} saving={saving} saveField={saveField} />
        )}

        {project.mode !== 'workflow' && <FindingCheckThresholdSection projectId={projectId} />}

        {project.mode !== 'workflow' && (
          <View style={{ marginTop: 16 }}>
            <FeatureMapSection projectId={projectId} />
          </View>
        )}

        <View style={{ marginTop: 16 }}>
          <RulesSettingsSection
            projectId={projectId}
            proposeAgentId={proposeAgentIdFor(project)}
            onSessionStarted={openStartedSession}
          />
        </View>

        <View style={{ marginTop: 12 }}>
          <ProjectDefaultAutomationSection projectId={projectId} onSaved={refreshProjects} />
        </View>

        <View style={{ marginTop: 12 }}>
          <ProjectEmailLogoSection projectId={projectId} />
        </View>

        <View style={styles.deleteSection}>
          <TouchableOpacity
            style={[styles.deleteBtn, confirmDelete && styles.deleteBtnConfirm]}
            onPress={handleDelete}
          >
            <Text style={[styles.deleteBtnText, confirmDelete && styles.deleteBtnTextConfirm]}>
              {confirmDelete ? 'Confirm Delete Project' : 'Delete Project'}
            </Text>
          </TouchableOpacity>
          {confirmDelete && (
            <Text style={styles.deleteWarning}>
              Permanently deletes agents, sessions, board, wiki, and all project data.
            </Text>
          )}
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}
const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.gray950 },
  content: { padding: 16, paddingBottom: 32 },
  label: { fontSize: 12, color: colors.gray400, marginBottom: 6, marginTop: 12 },
  input: {
    backgroundColor: colors.gray900,
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    color: colors.white,
    fontSize: 15,
  },
  readOnly: {
    fontSize: 13,
    color: colors.gray300,
    fontFamily: 'monospace',
    backgroundColor: colors.gray900,
    borderRadius: 8,
    padding: 12,
    borderWidth: 1,
    borderColor: colors.gray800,
  },
  toggleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    marginTop: 16,
  },
  navRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    marginTop: 16,
    borderWidth: 1,
    borderColor: colors.gray800,
    borderRadius: 8,
    backgroundColor: colors.gray900,
    padding: 12,
  },
  navArrow: { color: colors.gray400, fontSize: 20 },
  toggleTextCol: { flex: 1 },
  toggleTitle: { fontSize: 14, color: colors.gray200 },
  toggleDesc: { fontSize: 12, color: colors.gray500, marginTop: 2 },
  colorRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 10 },
  colorBtn: { width: 32, height: 32, borderRadius: 8 },
  colorBtnActive: { borderWidth: 2, borderColor: colors.white },
  deleteSection: {
    marginTop: 24,
    paddingTop: 16,
    borderTopWidth: 1,
    borderTopColor: colors.gray800,
  },
  deleteBtn: {
    alignSelf: 'flex-start',
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
    backgroundColor: colors.gray800,
  },
  deleteBtnConfirm: { backgroundColor: colors.red600 },
  deleteBtnText: { fontSize: 13, color: colors.gray500 },
  deleteBtnTextConfirm: { color: colors.white, fontWeight: '600' },
  deleteWarning: { fontSize: 12, color: colors.red400, marginTop: 8 },
  emptyText: { color: colors.gray500, padding: 16, fontSize: 14 },
});

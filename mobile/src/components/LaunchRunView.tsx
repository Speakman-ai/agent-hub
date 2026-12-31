import React from 'react';
import { ActivityIndicator, Linking, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import {
  decisionResultLabel,
  describeApproval,
  formatApprovalExpiry,
} from '@shared/utils/approvals';
import type { LaunchStepState, LaunchStepWire } from '@shared/utils/launchRun';
import {
  LAUNCH_STATE_LABELS,
  LAUNCH_STEP_STATE_LABELS,
  LAUNCH_VIEW_COPY,
  launchActorText,
  launchAnsweredText,
  launchAttemptsText,
  launchLimits,
  launchProgressText,
  launchStepLinks,
  type LaunchStepLink,
} from '@shared/utils/launchRunView';
import { limitLabel, limitUseText } from '@shared/utils/projectAutonomySettings';
import {
  AUTONOMY_REFRESH_MS,
  autonomySourceFrom,
  useProjectAutonomy,
} from '@shared/hooks/useProjectAutonomy';
import { useLaunchRun, type LaunchRunSource } from '@shared/hooks/useLaunchRun';
import { useApp } from '../context/AppContext';
import { useVisibleIntervalRefresh } from '../hooks/useVisibleIntervalRefresh';
import { api } from '../utils/api';
import { approvalEvents } from '../utils/approvalEvents';
import { launchRunEvents } from '../utils/launchRunEvents';
import { colors } from '../theme/colors';
import ApprovalActions from './ApprovalActions';
import ProjectAutonomyBar from './ProjectAutonomyBar';

const source: LaunchRunSource = {
  get: (projectId) => api.getLaunchRun(projectId),
  retry: (projectId) => api.retryLaunchRun(projectId),
  approval: (approvalId) => api.getApproval(approvalId),
  subscribe: (listener) => {
    const ends = [launchRunEvents.subscribe(listener), approvalEvents.subscribe(listener)];
    return () => ends.forEach((end) => end());
  },
};
const autonomySource = autonomySourceFrom(api);

const STEP_MARKS: Record<LaunchStepState, { mark: string; color: string }> = {
  pending: { mark: '○', color: colors.gray600 },
  running: { mark: '◐', color: colors.sky400 },
  waiting: { mark: '◷', color: colors.amber400 },
  done: { mark: '✓', color: colors.emerald400 },
  skipped: { mark: '–', color: colors.gray500 },
  failed: { mark: '✕', color: colors.red400 },
};

/**
 * The launch of a project created with the self-running option, with the same content as
 * the web view. Renders nothing for any other project.
 */
export default function LaunchRunView({
  project,
  navigation,
}: {
  project: { id: string; name?: string; autonomy?: unknown };
  navigation: any;
}) {
  const { projects, refreshProjects, setActiveAgentId, setActiveSessionId } = useApp();
  const launch = useLaunchRun(source, project, projects);
  const { state, reload: reloadSpend } = useProjectAutonomy(autonomySource, project, projects);
  useVisibleIntervalRefresh(
    () => Promise.all([launch.reload(), reloadSpend()]),
    AUTONOMY_REFRESH_MS,
    { enabled: !!project.autonomy },
  );
  const [linkProblem, setLinkProblem] = React.useState<string | null>(null);
  if (!project.autonomy) return null;

  const params = { projectId: project.id, project };
  const openLink = async ({ kind, id }: LaunchStepLink) => {
    setLinkProblem(null);
    if (kind === 'epic') return navigation.navigate('EpicDetail', { ...params, epicId: id });
    if (kind === 'deployment') {
      return navigation.navigate('Deployments', { ...params, deploymentId: id });
    }
    try {
      const session = await api.getSession(id);
      setActiveAgentId(session.agent_id);
      setActiveSessionId(id);
      navigation.navigate('Chat');
    } catch {
      setLinkProblem(LAUNCH_VIEW_COPY.sessionGone);
    }
  };

  const { run, approval, answered } = launch;
  const failed = launch.failed ? (
    <View testID="launch-load-failed">
      <Text style={styles.problem}>{LAUNCH_VIEW_COPY.failed}</Text>
      <TouchableOpacity accessibilityRole="button" onPress={() => void launch.reload()}>
        <Text style={styles.link}>Try again</Text>
      </TouchableOpacity>
    </View>
  ) : null;
  if (!run) return failed ?? <ActivityIndicator color={colors.gray400} />;

  const waiting = run.waitingOn;
  const { liveUrl } = run;
  const limits = launchLimits(state);

  const stepRow = (step: LaunchStepWire) => {
    const current = waiting?.step === step.id;
    const attempts = launchAttemptsText(step);
    const { mark, color } = STEP_MARKS[step.state];
    return (
      <View key={step.id} style={styles.step} testID={`launch-step-${step.id}`}>
        <Text style={[styles.mark, { color }]}>{mark}</Text>
        <View style={styles.stepBody}>
          <View style={styles.row}>
            <Text style={[styles.text, styles.flex, step.state === 'pending' && styles.dim]}>
              {step.label}
            </Text>
            <Text style={styles.hint}>{LAUNCH_STEP_STATE_LABELS[step.state]}</Text>
          </View>
          {step.reason ? (
            <Text style={[styles.hint, step.state === 'failed' && styles.problem]}>
              {step.reason.text}
            </Text>
          ) : null}
          {step.reason?.detail ? <Text style={styles.hint}>{step.reason.detail}</Text> : null}
          {current && !approval && !answered ? (
            <Text style={styles.dimHint} testID="launch-waiting-for">
              {launchActorText(waiting, state)}
            </Text>
          ) : null}
          {current && answered ? (
            <Text style={styles.good} testID="launch-answered">
              {launchAnsweredText(decisionResultLabel(answered))}
            </Text>
          ) : null}
          {attempts ? <Text style={styles.dimHint}>{attempts}</Text> : null}
          {current && approval ? (
            <View style={styles.approval} testID="launch-approval">
              <Text style={styles.text}>
                {`${LAUNCH_VIEW_COPY.approve}: ${describeApproval(approval)} (${formatApprovalExpiry(approval.expiresAt)})`}
              </Text>
              {approval.details ? <Text style={styles.hint}>{approval.details}</Text> : null}
              <ApprovalActions
                key={approval.id}
                approval={approval}
                onSettled={launch.onSettled}
                testIDPrefix="launch-approval"
              />
            </View>
          ) : null}
          {step.state === 'failed' ? (
            run.canRetry ? (
              <TouchableOpacity
                testID="launch-retry"
                accessibilityRole="button"
                accessibilityState={{ disabled: launch.busy }}
                disabled={launch.busy}
                onPress={() => void launch.retry()}
                style={[styles.button, launch.busy && styles.off]}
              >
                <Text style={styles.buttonText}>{LAUNCH_VIEW_COPY.retry}</Text>
              </TouchableOpacity>
            ) : (
              <Text style={styles.dimHint}>{LAUNCH_VIEW_COPY.retryAsk}</Text>
            )
          ) : null}
          {step.state === 'failed' && launch.problem ? (
            <Text style={styles.problem}>{launch.problem}</Text>
          ) : null}
          <View style={styles.links}>
            {launchStepLinks(step).map((link) => (
              <TouchableOpacity
                key={link.kind}
                accessibilityRole="link"
                onPress={() => void openLink(link)}
                testID={`launch-link-${step.id}-${link.kind}`}
              >
                <Text style={styles.link}>{link.label}</Text>
              </TouchableOpacity>
            ))}
          </View>
        </View>
      </View>
    );
  };

  return (
    <View style={styles.container} testID="launch-run">
      {failed}
      <View style={styles.row}>
        <Text style={styles.state} testID="launch-state">
          {LAUNCH_STATE_LABELS[run.state]}
        </Text>
        <Text style={styles.hint}>{launchProgressText(run)}</Text>
      </View>
      <ProjectAutonomyBar
        project={project}
        revision={projects}
        onProjectsChange={refreshProjects}
        onOpenSettings={() => navigation.navigate('ProjectSettings', params)}
      />
      {liveUrl ? (
        <TouchableOpacity
          style={styles.card}
          accessibilityRole="link"
          onPress={() => void Linking.openURL(liveUrl)}
          testID="launch-live"
        >
          <Text style={styles.text}>{LAUNCH_VIEW_COPY.live}</Text>
          <Text style={styles.link}>{liveUrl}</Text>
        </TouchableOpacity>
      ) : null}
      {linkProblem ? <Text style={styles.problem}>{linkProblem}</Text> : null}
      <View style={styles.card}>{run.steps.map(stepRow)}</View>
      {limits.length > 0 ? (
        <View style={styles.card} testID="launch-spend">
          <View style={styles.row}>
            <Text style={[styles.text, styles.flex]}>{LAUNCH_VIEW_COPY.spend}</Text>
            <TouchableOpacity
              accessibilityRole="link"
              onPress={() => navigation.navigate('ProjectCosts', params)}
            >
              <Text style={styles.link}>{LAUNCH_VIEW_COPY.costs}</Text>
            </TouchableOpacity>
          </View>
          {limits.map((limit) => (
            <Text key={`${limit.limit}:${limit.window}`} style={styles.hint}>
              {`${limitLabel(limit)}: ${limitUseText(limit)}`}
            </Text>
          ))}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { gap: 12 },
  flex: { flex: 1 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  state: {
    color: colors.white,
    fontSize: 13,
    fontWeight: '600',
    borderWidth: 1,
    borderColor: colors.gray600,
    borderRadius: 12,
    paddingHorizontal: 10,
    paddingVertical: 3,
  },
  card: {
    borderWidth: 1,
    borderColor: colors.gray800,
    borderRadius: 10,
    backgroundColor: colors.gray900,
    padding: 12,
    gap: 6,
  },
  step: { flexDirection: 'row', gap: 10, paddingVertical: 8 },
  mark: { width: 16, fontSize: 15, textAlign: 'center' },
  stepBody: { flex: 1, gap: 4 },
  text: { color: colors.gray100, fontSize: 14 },
  dim: { color: colors.gray500 },
  hint: { color: colors.gray400, fontSize: 12, lineHeight: 17 },
  dimHint: { color: colors.gray500, fontSize: 12, lineHeight: 17 },
  good: { color: colors.emerald400, fontSize: 12 },
  problem: { color: colors.red400, fontSize: 12, lineHeight: 17 },
  approval: {
    gap: 8,
    padding: 10,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: colors.amber400,
    backgroundColor: colors.amber900_40,
  },
  button: {
    alignSelf: 'flex-start',
    borderRadius: 8,
    paddingHorizontal: 14,
    paddingVertical: 8,
    backgroundColor: colors.blue600,
  },
  off: { opacity: 0.5 },
  buttonText: { color: colors.white, fontSize: 13, fontWeight: '600' },
  links: { flexDirection: 'row', flexWrap: 'wrap', gap: 14 },
  link: { color: colors.sky400, fontSize: 12, paddingVertical: 3 },
});

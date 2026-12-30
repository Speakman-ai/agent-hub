import React from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { AUTONOMY_COPY, autonomyStatus } from '@shared/utils/projectAutonomySettings';
import {
  AUTONOMY_REFRESH_MS,
  autonomySourceFrom,
  useProjectAutonomy,
} from '@shared/hooks/useProjectAutonomy';
import { useVisibleIntervalRefresh } from '../hooks/useVisibleIntervalRefresh';
import { api } from '../utils/api';
import { colors } from '../theme/colors';

const autonomySource = autonomySourceFrom(api);

/**
 * Pause for a self-running project, as in the web top bar. While its automatic
 * work is paused or stopped, says why. Renders nothing for any other project.
 */
export default function ProjectAutonomyBar({
  project,
  revision,
  onProjectsChange,
  onOpenSettings,
}: {
  project: { id: string; autonomy?: unknown };
  revision?: unknown;
  onProjectsChange?: () => void;
  onOpenSettings: () => void;
}) {
  const { state, busy, problem, pause, resume, takeOver, reload } = useProjectAutonomy(
    autonomySource,
    project,
    revision,
    onProjectsChange,
  );
  useVisibleIntervalRefresh(reload, AUTONOMY_REFRESH_MS, { enabled: !!project.autonomy });
  const status = autonomyStatus(state);
  if (!state || !status) return null;
  const held = status.kind !== 'running';
  const locked = busy || !state.canChange;

  const button = (label: string, a11y: string, testID: string, off: boolean, press: () => void) => (
    <TouchableOpacity
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={a11y}
      accessibilityState={{ disabled: off }}
      accessibilityHint={state.canChange ? undefined : AUTONOMY_COPY.readOnly}
      disabled={off}
      onPress={press}
      style={[styles.button, off && styles.off]}
    >
      <Text style={styles.buttonText}>{label}</Text>
    </TouchableOpacity>
  );

  return (
    <View style={[styles.bar, held && styles.held]} testID="autonomy-bar">
      <View style={styles.textCol}>
        <Text style={[styles.text, held && styles.heldText]} testID="autonomy-bar-text">
          {status.kind === 'running' ? 'Self-running is on' : status.text}
        </Text>
        {problem ? <Text style={styles.problem}>Not changed: {problem}</Text> : null}
      </View>
      {held && state.ownerProblem && state.canTakeOver
        ? button(
            AUTONOMY_COPY.takeOver,
            'Take over automatic work',
            'autonomy-bar-take-over',
            busy,
            () => void takeOver(),
          )
        : null}
      {status.kind === 'stopped' && status.atCap
        ? button(
            state.canChange ? 'Change cap' : 'View caps',
            'Open the model spend caps',
            'autonomy-bar-caps',
            false,
            onOpenSettings,
          )
        : null}
      {status.kind === 'paused'
        ? button(
            'Resume',
            'Resume automatic work',
            'autonomy-bar-resume',
            locked,
            () => void resume(),
          )
        : button('Pause', 'Pause automatic work', 'autonomy-bar-pause', locked, () => void pause())}
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderBottomWidth: 1,
    borderBottomColor: colors.gray800,
    backgroundColor: colors.gray950,
  },
  held: { backgroundColor: colors.amber900_40 },
  textCol: { flex: 1 },
  text: { fontSize: 12, color: colors.gray400 },
  heldText: { color: colors.amber400 },
  problem: { fontSize: 12, color: colors.red400 },
  button: {
    borderWidth: 1,
    borderColor: colors.gray600,
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  off: { opacity: 0.5 },
  buttonText: { fontSize: 12, color: colors.gray200 },
});

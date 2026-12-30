import React from 'react';
import { AppState, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import {
  useProductionDeploys,
  type ProductionDeploysSource,
} from '@shared/hooks/useProductionDeploys';
import type { DeployHealthTone } from '@shared/utils/deployHealth';
import { DEPLOY_LATEST_LABEL, PRODUCTION_DEPLOYS_TITLE } from '@shared/utils/productionDeploy';
import { colors } from '../theme/colors';
import { api } from '../utils/api';
import { parseDate } from '../utils/time';

const TONE_COLOR: Record<DeployHealthTone, string> = {
  ok: colors.emerald400,
  busy: colors.sky300,
  bad: colors.red400,
  undone: colors.amber400,
  off: colors.gray400,
};

const source: ProductionDeploysSource = {
  listDeployments: (projectId, query) => api.listDeployments(projectId, query),
  getDeployment: (projectId, id) => api.getDeployment(projectId, id),
  triggerDeployment: (projectId, env, body) => api.triggerDeployment(projectId, env, body),
  approveDeployment: (projectId, id) => api.approveDeployment(projectId, id),
};

/** The deploys of a production app, as on the web. `canDeploy`: there is an app to replace. */
export default function ProductionDeployList({
  projectId,
  canManage,
  canDeploy,
  navigation,
}: {
  projectId: string;
  canManage: boolean;
  canDeploy: boolean;
  navigation?: any;
}) {
  const d = useProductionDeploys(
    source,
    projectId,
    () => AppState.currentState === 'active' && navigation?.isFocused?.() !== false,
  );
  const deployButton = canManage && canDeploy;
  if (!d.rows.length && !deployButton && !d.problem) return null;
  const button = (label: string, onPress: () => void, disabled = false) => (
    <TouchableOpacity
      style={[styles.button, disabled && styles.disabled]}
      disabled={disabled}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
    >
      <Text style={styles.buttonText}>{label}</Text>
    </TouchableOpacity>
  );
  return (
    <View style={styles.list} testID="production-deploys">
      <Text style={styles.title}>{PRODUCTION_DEPLOYS_TITLE}</Text>
      {deployButton
        ? button(DEPLOY_LATEST_LABEL, () => void d.deployLatest(), d.busy || d.underWay)
        : null}
      {d.problem ? <Text style={styles.error}>{d.problem}</Text> : null}
      {d.rows.map((row) => (
        <View key={row.id} style={styles.row} testID="production-deploy">
          <Text style={[styles.outcome, { color: TONE_COLOR[row.outcome.tone] }]}>
            {row.switchedBack ? `${row.outcome.label}, switched back` : row.outcome.label}
          </Text>
          <Text style={styles.range}>{row.range}</Text>
          <Text style={styles.meta}>
            {[row.duration, row.startedAt && parseDate(row.startedAt)?.toLocaleString()]
              .filter(Boolean)
              .join(' · ')}
          </Text>
          {row.error ? <Text style={styles.error}>{row.error}</Text> : null}
          {row.notes.map((note) => (
            <Text key={note} style={styles.warning}>
              {note}
            </Text>
          ))}
          <View style={styles.actions}>
            {canManage && row.waits
              ? button('Approve', () => void d.approve(row.id), d.busy)
              : null}
            {button(row.steps ? 'Hide steps' : 'Show steps', () => void d.toggleSteps(row.id))}
          </View>
          {row.steps?.map((step) => (
            <View key={step.id}>
              <Text style={styles.meta}>
                {step.name}: {step.status}
              </Text>
              {step.error && step.error !== row.error ? (
                <Text style={styles.output}>{step.error}</Text>
              ) : null}
            </View>
          ))}
        </View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  list: { borderTopWidth: 1, borderTopColor: colors.gray800, paddingTop: 10, gap: 8 },
  title: { fontSize: 14, fontWeight: '600', color: colors.white },
  row: { borderTopWidth: 1, borderTopColor: colors.gray800, paddingTop: 8, gap: 4 },
  outcome: { fontSize: 13, fontWeight: '600' },
  range: { fontSize: 13, color: colors.gray200 },
  meta: { fontSize: 12, color: colors.gray500 },
  warning: { fontSize: 12, color: colors.amber400 },
  error: { fontSize: 12, color: colors.red400 },
  output: { fontSize: 11, color: colors.gray300, fontFamily: 'monospace' },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  button: {
    alignSelf: 'flex-start',
    borderRadius: 8,
    borderWidth: 1,
    borderColor: colors.gray700,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  buttonText: { fontSize: 12, color: colors.gray200 },
  disabled: { opacity: 0.5 },
});

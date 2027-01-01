import React from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import {
  SETUP_STATUS_REFRESH_MS,
  setupStatusSourceFrom,
  useProjectSetupStatus,
  type StartedSetupSession,
} from '@shared/hooks/useProjectSetupStatus';
import {
  SETUP_ITEM_STATE_LABELS,
  SETUP_STATUS_COPY,
  setupCheckedText,
  setupRunDetail,
  type SetupItemState,
} from '@shared/utils/setupStatus';
import { useVisibleIntervalRefresh } from '../../hooks/useVisibleIntervalRefresh';
import { api } from '../../utils/api';
import { colors } from '../../theme/colors';

const source = setupStatusSourceFrom(api);

const STATE_COLOR: Record<SetupItemState, string> = {
  ready: colors.emerald400,
  missing: colors.amber400,
  failing: colors.red400,
  unknown: colors.blue400,
  not_needed: colors.gray400,
};

function Button({
  label,
  accessibilityLabel,
  testID,
  disabled = false,
  primary = false,
  onPress,
}: {
  label: string;
  accessibilityLabel?: string;
  testID: string;
  disabled?: boolean;
  primary?: boolean;
  onPress: () => void;
}) {
  return (
    <TouchableOpacity
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={[styles.button, primary && styles.primary, disabled && styles.off]}
    >
      <Text style={styles.buttonText}>{label}</Text>
    </TouchableOpacity>
  );
}

/**
 * What a project created with the self-running option has set up and what is
 * missing, with the same rows as the web list. Renders nothing for any other
 * project.
 */
export default function ProjectSetupStatus({
  project,
  revision,
  onSessionStarted,
}: {
  project: { id: string; autonomy?: unknown };
  /** The project list. A new one means something changed on the server. */
  revision?: unknown;
  onSessionStarted?: (session: StartedSetupSession) => void;
}) {
  const s = useProjectSetupStatus(source, project, revision, onSessionStarted);
  useVisibleIntervalRefresh(s.reload, SETUP_STATUS_REFRESH_MS, { enabled: !!project.autonomy });
  if (!project.autonomy) return null;
  const startable = !!s.items?.some((item) => item.start);
  return (
    <View style={styles.section} testID="project-setup-status">
      <Text style={styles.heading}>{SETUP_STATUS_COPY.title}</Text>
      <Text style={styles.hint}>{SETUP_STATUS_COPY.hint}</Text>
      {!s.items && !s.failed ? <Text style={styles.hint}>Loading…</Text> : null}
      {!s.items && s.failed ? (
        <>
          <Text style={styles.problem}>{SETUP_STATUS_COPY.loadFailed}</Text>
          <Button label="Try again" testID="setup-retry" onPress={() => void s.reload()} />
        </>
      ) : null}
      {startable && !s.canStart ? (
        <Text style={styles.warn} testID="setup-read-only">
          {SETUP_STATUS_COPY.readOnly}
        </Text>
      ) : null}
      {s.canStart && s.items?.some((item) => item.start?.unattended) ? (
        <Text style={styles.hint}>{SETUP_STATUS_COPY.startUnattendedHint}</Text>
      ) : null}
      {s.problem ? (
        <Text style={styles.problem} testID="setup-problem">
          Not started: {s.problem}
        </Text>
      ) : null}
      {s.items?.map((item) => {
        const detail = setupRunDetail(item);
        return (
          <View key={item.id} style={styles.item} testID={`setup-item-${item.id}`}>
            <View style={styles.row}>
              <Text style={styles.title}>{item.label}</Text>
              <Text
                style={[styles.state, { color: STATE_COLOR[item.state] }]}
                testID={`setup-state-${item.id}`}
              >
                {SETUP_ITEM_STATE_LABELS[item.state]}
              </Text>
            </View>
            <Text style={styles.reason}>{item.reason}</Text>
            {detail ? <Text style={styles.hint}>{detail}</Text> : null}
            <Text style={styles.hint}>{setupCheckedText(item)}</Text>
            {item.start ? (
              <View style={styles.actions}>
                <Button
                  primary
                  label={SETUP_STATUS_COPY.start}
                  accessibilityLabel={`${SETUP_STATUS_COPY.start}: ${item.label}`}
                  testID={`setup-start-${item.id}`}
                  disabled={s.locked}
                  onPress={() => void s.start(item, false)}
                />
                {item.start.unattended ? (
                  <Button
                    label={SETUP_STATUS_COPY.startUnattended}
                    accessibilityLabel={`${SETUP_STATUS_COPY.startUnattended}: ${item.label}`}
                    testID={`setup-start-unattended-${item.id}`}
                    disabled={s.locked}
                    onPress={() => void s.start(item, true)}
                  />
                ) : null}
              </View>
            ) : null}
          </View>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  section: {
    marginTop: 16,
    padding: 12,
    gap: 10,
    borderWidth: 1,
    borderColor: colors.gray800,
    borderRadius: 8,
  },
  heading: { fontSize: 16, fontWeight: '600', color: colors.white },
  item: { gap: 4, paddingTop: 10, borderTopWidth: 1, borderTopColor: colors.gray800 },
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 4 },
  title: { fontSize: 14, color: colors.gray200, flexShrink: 1 },
  state: { fontSize: 12, fontWeight: '600' },
  reason: { fontSize: 12, color: colors.gray300 },
  hint: { fontSize: 12, color: colors.gray500 },
  warn: { fontSize: 12, color: colors.amber400 },
  problem: { fontSize: 12, color: colors.red400 },
  button: {
    alignSelf: 'flex-start',
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 8,
    backgroundColor: colors.gray700,
  },
  primary: { backgroundColor: colors.blue600 },
  off: { opacity: 0.5 },
  buttonText: { fontSize: 13, color: colors.white },
});

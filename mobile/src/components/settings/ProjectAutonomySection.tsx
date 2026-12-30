import React from 'react';
import { StyleSheet, Switch, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { AUTONOMY_PAUSE_REASON_MAX } from '@shared/utils/projectAutonomy';
import {
  AUTONOMY_COPY,
  AUTONOMY_LEVEL_OPTIONS,
  limitLabel,
  SELF_RUNNING_ALLOWS,
  autonomyOwnerLabel,
  autonomyStatus,
  limitUseText,
} from '@shared/utils/projectAutonomySettings';
import {
  AUTONOMY_REFRESH_MS,
  autonomySourceFrom,
  useAutonomySettings,
} from '@shared/hooks/useProjectAutonomy';
import { useVisibleIntervalRefresh } from '../../hooks/useVisibleIntervalRefresh';
import { api } from '../../utils/api';
import { colors } from '../../theme/colors';

const autonomySource = autonomySourceFrom(api);

function Button({
  label,
  testID,
  disabled = false,
  primary = false,
  onPress,
}: {
  label: string;
  testID: string;
  disabled?: boolean;
  primary?: boolean;
  onPress: () => void;
}) {
  return (
    <TouchableOpacity
      testID={testID}
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={[styles.button, primary && styles.primary, disabled && styles.off]}
    >
      <Text style={styles.buttonText}>{label}</Text>
    </TouchableOpacity>
  );
}

function SwitchRow({
  title,
  hint,
  value,
  disabled,
  onChange,
  testID,
}: {
  title: string;
  hint: string;
  value: boolean;
  disabled: boolean;
  onChange: (on: boolean) => void;
  testID: string;
}) {
  return (
    <View style={styles.row}>
      <View style={styles.textCol}>
        <Text style={styles.title}>{title}</Text>
        <Text style={styles.hint}>{hint}</Text>
      </View>
      <Switch
        testID={testID}
        accessibilityLabel={title}
        value={value}
        disabled={disabled}
        onValueChange={onChange}
        trackColor={{ true: colors.emerald600, false: colors.gray600 }}
      />
    </View>
  );
}

/**
 * Autonomy settings of a project created with the self-running option, with the
 * same fields as the web section. Renders nothing for any other project.
 */
export default function ProjectAutonomySection({
  project,
  revision,
  onProjectsChange,
}: {
  project: { id: string; autonomy?: unknown };
  /** The project list. A new one means something changed on the server. */
  revision?: unknown;
  onProjectsChange?: () => void;
}) {
  const s = useAutonomySettings(autonomySource, project, revision, onProjectsChange);
  useVisibleIntervalRefresh(s.reload, AUTONOMY_REFRESH_MS, { enabled: !!project.autonomy });
  if (!project.autonomy) return null;
  if (!s.state) {
    return (
      <View style={styles.section}>
        <Text style={styles.heading}>Autonomy</Text>
        {s.failed ? (
          <>
            <Text style={styles.problem}>The autonomy settings could not be loaded.</Text>
            <Button label="Try again" testID="autonomy-retry" onPress={() => void s.reload()} />
          </>
        ) : (
          <Text style={styles.hint}>Loading…</Text>
        )}
      </View>
    );
  }
  const { state, locked } = s;
  const { autonomy } = state;
  const status = autonomyStatus(state);
  const shownLevel = s.reviewing ? 'self_running' : autonomy.level;
  const asked = s.kinds.filter((k) => k.asks);
  const capped = state.limits.filter((l) => l.capUsd !== null);

  return (
    <View style={styles.section} testID="project-autonomy-section">
      <Text style={styles.heading}>Autonomy</Text>
      {!state.canChange ? (
        <Text style={styles.warn} testID="autonomy-read-only">
          {AUTONOMY_COPY.readOnly}
        </Text>
      ) : null}
      {s.problem ? (
        <Text style={styles.problem} testID="autonomy-problem">
          Not saved: {s.problem}
        </Text>
      ) : null}

      <SwitchRow
        title={AUTONOMY_COPY.enabled}
        hint={AUTONOMY_COPY.enabledHint}
        value={autonomy.enabled}
        disabled={locked}
        onChange={(on) => void s.setEnabled(on)}
        testID="autonomy-enabled"
      />

      {status && status.kind !== 'running' ? (
        <Text style={styles.warn} testID="autonomy-status">
          {status.text}
        </Text>
      ) : null}
      {!autonomy.enabled && autonomy.paused ? (
        <Text style={styles.hint}>{AUTONOMY_COPY.offHint}</Text>
      ) : null}
      {autonomy.paused ? (
        <Button
          primary
          label="Resume"
          testID="autonomy-resume"
          disabled={locked}
          onPress={() => void s.resume()}
        />
      ) : autonomy.enabled ? (
        <View>
          <View style={styles.inline}>
            <TextInput
              testID="autonomy-pause-reason"
              accessibilityLabel={AUTONOMY_COPY.pauseReason}
              style={[styles.input, styles.textCol]}
              value={s.reason}
              onChangeText={s.setReason}
              maxLength={AUTONOMY_PAUSE_REASON_MAX}
              editable={!locked}
              placeholder={AUTONOMY_COPY.pauseReason}
              placeholderTextColor={colors.gray600}
            />
            <Button
              label="Pause"
              testID="autonomy-pause"
              disabled={locked}
              onPress={() => void s.pause()}
            />
          </View>
          <Text style={styles.hint}>{AUTONOMY_COPY.pauseHint}</Text>
        </View>
      ) : null}

      <Text style={styles.title}>Level</Text>
      {AUTONOMY_LEVEL_OPTIONS.map(({ level, label, description }) => (
        <TouchableOpacity
          key={level}
          testID={`autonomy-level-${level}`}
          accessibilityRole="radio"
          accessibilityState={{ checked: shownLevel === level, disabled: locked }}
          disabled={locked}
          onPress={() => void s.chooseLevel(level)}
          style={[styles.option, shownLevel === level && styles.chosen, locked && styles.off]}
        >
          <Text style={styles.title}>{label}</Text>
          <Text style={styles.hint}>{description}</Text>
        </TouchableOpacity>
      ))}

      {s.reviewing ? (
        <View style={styles.review} testID="autonomy-review">
          <Text style={styles.title}>Agents may then, without asking:</Text>
          {SELF_RUNNING_ALLOWS.map((line) => (
            <Text key={line} style={styles.item}>
              • {line}
            </Text>
          ))}
          <Text style={styles.title}>They still ask a person first for:</Text>
          {asked.length ? (
            asked.map((k) => (
              <Text key={k.kind} style={styles.item}>
                • {k.label}
              </Text>
            ))
          ) : (
            <Text style={styles.item}>Nothing. Every action on the list is off.</Text>
          )}
          <Text style={styles.title}>{AUTONOMY_COPY.capsTitle}:</Text>
          {s.hasCap ? (
            capped.map((l) => (
              <Text key={`${l.limit}-${l.window}`} style={styles.item}>
                • {limitLabel(l)}: {limitUseText(l)}
              </Text>
            ))
          ) : (
            <Text style={styles.warn} testID="autonomy-cap-needed">
              {AUTONOMY_COPY.capNeeded}
            </Text>
          )}
          <View style={styles.inline}>
            <Button
              primary
              label="Switch to Self-running"
              testID="autonomy-review-confirm"
              disabled={locked || !s.hasCap}
              onPress={() => void s.confirmSelfRunning()}
            />
            <Button label="Cancel" testID="autonomy-review-cancel" onPress={s.cancelReview} />
          </View>
        </View>
      ) : null}

      <View style={styles.row}>
        <View style={styles.textCol}>
          <Text style={styles.title}>{AUTONOMY_COPY.runsAs}</Text>
          <Text style={styles.hint}>{AUTONOMY_COPY.runsAsHint}</Text>
        </View>
        <Text style={styles.owner} testID="autonomy-owner">
          {autonomyOwnerLabel(state)}
        </Text>
      </View>
      {state.canTakeOver ? (
        <View style={styles.row}>
          <Text style={[styles.hint, styles.textCol]}>{AUTONOMY_COPY.takeOverHint}</Text>
          <Button
            primary={!!state.ownerProblem}
            label={AUTONOMY_COPY.takeOver}
            testID="autonomy-take-over"
            disabled={locked}
            onPress={() => void s.takeOver()}
          />
        </View>
      ) : null}

      <Text style={styles.title}>{AUTONOMY_COPY.capsTitle}</Text>
      <Text style={styles.hint}>{AUTONOMY_COPY.capsHint}</Text>
      <View style={styles.inline}>
        {(
          [
            ['daily', 'Per day (USD)', s.daily, s.setDaily],
            ['monthly', 'Per month (USD)', s.monthly, s.setMonthly],
          ] as const
        ).map(([key, label, value, set]) => (
          <View key={key} style={styles.textCol}>
            <Text style={styles.hint}>{label}</Text>
            <TextInput
              testID={`autonomy-cap-${key}`}
              accessibilityLabel={label}
              style={styles.input}
              value={value}
              onChangeText={set}
              keyboardType="decimal-pad"
              editable={!locked}
              placeholder="No cap"
              placeholderTextColor={colors.gray600}
            />
          </View>
        ))}
      </View>
      {s.capsChanged && s.capsError ? (
        <Text style={styles.problem} testID="autonomy-caps-error">
          {s.capsError}
        </Text>
      ) : null}
      <Button
        primary
        label="Save caps"
        testID="autonomy-caps-save"
        disabled={locked || !s.capsChanged || !!s.capsError}
        onPress={() => void s.saveCaps()}
      />
      <Text style={styles.title}>{AUTONOMY_COPY.totalCapTitle} (USD)</Text>
      <Text style={styles.hint}>{AUTONOMY_COPY.totalCapHint}</Text>
      <TextInput
        testID="autonomy-cap-total"
        accessibilityLabel={AUTONOMY_COPY.totalCapTitle}
        style={styles.input}
        value={s.total}
        onChangeText={s.setTotal}
        keyboardType="decimal-pad"
        editable={!locked}
        placeholder="No cap"
        placeholderTextColor={colors.gray600}
      />
      {s.totalChanged && s.totalError ? (
        <Text style={styles.problem} testID="autonomy-total-error">
          {s.totalError}
        </Text>
      ) : null}
      <Button
        primary
        label="Save total cap"
        testID="autonomy-total-save"
        disabled={locked || !s.totalChanged || !!s.totalError}
        onPress={() => void s.saveTotal()}
      />
      {state.limits.map((l) => (
        <Text
          key={`${l.limit}-${l.window}`}
          style={l.reached ? styles.warn : styles.hint}
          testID={`autonomy-spend-${l.limit === 'total_spend' ? 'total' : l.window}`}
        >
          {limitLabel(l)}: {limitUseText(l)}
        </Text>
      ))}

      <Text style={styles.title}>{AUTONOMY_COPY.askTitle}</Text>
      <Text style={styles.hint}>{AUTONOMY_COPY.askHint}</Text>
      {s.kinds.map((k) => (
        <SwitchRow
          key={k.kind}
          title={k.label}
          hint={k.description}
          value={k.asks}
          disabled={locked}
          onChange={(asks) => void s.setAsks(k.kind, asks)}
          testID={`autonomy-ask-${k.kind}`}
        />
      ))}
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
  row: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  inline: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 8 },
  textCol: { flex: 1 },
  title: { fontSize: 14, color: colors.gray200 },
  hint: { fontSize: 12, color: colors.gray500 },
  item: { fontSize: 12, color: colors.gray300 },
  warn: { fontSize: 12, color: colors.amber400 },
  problem: { fontSize: 12, color: colors.red400 },
  owner: { fontSize: 13, color: colors.gray300, flexShrink: 1 },
  input: {
    backgroundColor: colors.gray900,
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    color: colors.white,
    fontSize: 14,
  },
  option: { padding: 10, borderWidth: 1, borderColor: colors.gray700, borderRadius: 8 },
  chosen: { borderColor: colors.blue500 },
  review: {
    padding: 12,
    gap: 6,
    borderWidth: 1,
    borderColor: colors.amber400,
    borderRadius: 8,
  },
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

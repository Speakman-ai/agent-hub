import React from 'react';
import { StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import {
  GOALS_REFRESH_MS,
  goalsSourceFrom,
  useProjectGoals,
  type GoalsSession,
} from '@shared/hooks/useProjectGoals';
import {
  ENTERED_NUMBER_SOURCE,
  GOALS_COPY,
  GOAL_MEASURE_NAME_MAX,
  GOAL_MEASURE_UNIT_MAX,
  GOAL_TEXT_FIELDS,
  GOAL_TEXT_MAX,
  measureReadText,
  measureSourceText,
  measureValueText,
} from '@shared/utils/projectGoals';
import { useVisibleIntervalRefresh } from '../../hooks/useVisibleIntervalRefresh';
import { api } from '../../utils/api';
import { colors } from '../../theme/colors';

const source = goalsSourceFrom(api);

type State = ReturnType<typeof useProjectGoals>;

function Button({
  label,
  testID,
  accessibilityLabel,
  disabled = false,
  primary = false,
  onPress,
}: {
  label: string;
  testID: string;
  accessibilityLabel?: string;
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

function GoalsForm({ s }: { s: State }) {
  const { draft, data } = s;
  if (!draft || !data) return null;
  return (
    <View style={styles.group} testID="goals-form">
      {draft.goals ? (
        <>
          {GOAL_TEXT_FIELDS.map(({ key, label, hint }) => (
            <View key={key} style={styles.part}>
              <Text style={styles.title}>{label}</Text>
              <Text style={styles.hint}>{hint}</Text>
              <TextInput
                testID={`goals-input-${key}`}
                accessibilityLabel={label}
                style={[styles.input, styles.multiline]}
                multiline
                maxLength={GOAL_TEXT_MAX}
                value={draft.goals![key]}
                onChangeText={(text) => s.setText(key, text)}
              />
            </View>
          ))}
          <Text style={styles.title}>{GOALS_COPY.measures}</Text>
          {draft.goals.measures.map((m, i) => {
            const known = data.sources.some((o) => o.key === m.source);
            const options = [
              ...(known ? [] : [{ key: m.source, label: m.source }]),
              ...data.sources,
            ];
            return (
              <View key={i} style={styles.item} testID={`goals-measure-input-${i}`}>
                <TextInput
                  testID={`goals-measure-name-${i}`}
                  accessibilityLabel={GOALS_COPY.measureName}
                  placeholder={GOALS_COPY.measureName}
                  placeholderTextColor={colors.gray600}
                  style={styles.input}
                  maxLength={GOAL_MEASURE_NAME_MAX}
                  value={m.name}
                  onChangeText={(name) => s.setMeasure(i, { name })}
                />
                <Text style={styles.hint}>{GOALS_COPY.measureSource}</Text>
                <View style={styles.actions}>
                  {options.map((o) => (
                    <TouchableOpacity
                      key={o.key}
                      testID={`goals-measure-source-${i}-${o.key}`}
                      accessibilityRole="radio"
                      accessibilityLabel={o.label}
                      accessibilityState={{ checked: o.key === m.source }}
                      style={[styles.option, o.key === m.source && styles.primary]}
                      onPress={() => s.setMeasure(i, { source: o.key })}
                    >
                      <Text style={styles.buttonText}>{o.label}</Text>
                    </TouchableOpacity>
                  ))}
                </View>
                {m.source === ENTERED_NUMBER_SOURCE ? (
                  <TextInput
                    testID={`goals-measure-unit-${i}`}
                    accessibilityLabel={GOALS_COPY.measureUnit}
                    placeholder={GOALS_COPY.measureUnit}
                    placeholderTextColor={colors.gray600}
                    style={styles.input}
                    maxLength={GOAL_MEASURE_UNIT_MAX}
                    value={m.unit ?? ''}
                    onChangeText={(unit) => s.setMeasure(i, { unit: unit || null })}
                  />
                ) : null}
                <Button
                  label={GOALS_COPY.removeMeasure}
                  accessibilityLabel={`${GOALS_COPY.removeMeasure} ${m.name || `measure ${i + 1}`}`}
                  testID={`goals-remove-measure-${i}`}
                  onPress={() => s.removeMeasure(i)}
                />
              </View>
            );
          })}
          {s.canAddMeasure ? (
            <Button
              label={GOALS_COPY.addMeasure}
              testID="goals-add-measure"
              onPress={s.addMeasure}
            />
          ) : null}
        </>
      ) : (
        <TextInput
          testID="goals-input-file"
          accessibilityLabel={GOALS_COPY.repair}
          style={[styles.input, styles.multiline]}
          multiline
          autoCapitalize="none"
          autoCorrect={false}
          value={draft.content ?? ''}
          onChangeText={s.setContent}
        />
      )}
      <Text style={styles.hint}>{GOALS_COPY.saveHint}</Text>
      <View style={styles.actions}>
        <Button
          primary
          label={GOALS_COPY.save}
          testID="goals-save"
          disabled={s.busy}
          onPress={() => void s.saveEdit()}
        />
        <Button
          label={GOALS_COPY.cancel}
          testID="goals-cancel"
          disabled={s.busy}
          onPress={s.cancelEdit}
        />
      </View>
    </View>
  );
}

function Measures({ s }: { s: State }) {
  const { data } = s;
  if (!data) return null;
  return (
    <View style={styles.group}>
      <Text style={styles.title}>{GOALS_COPY.measures}</Text>
      {data.measures.length === 0 ? <Text style={styles.hint}>{GOALS_COPY.noMeasures}</Text> : null}
      {data.measures.map((m) => (
        <View key={m.id} style={styles.item} testID={`goal-measure-${m.id}`}>
          <View style={styles.row}>
            <Text style={styles.name}>{m.name}</Text>
            <Text
              style={[styles.value, m.value === null && styles.unreadable]}
              testID={`goal-value-${m.id}`}
            >
              {measureValueText(m)}
            </Text>
          </View>
          <Text style={styles.text}>{measureSourceText(m)}</Text>
          <Text style={styles.hint} testID={`goal-read-${m.id}`}>
            {measureReadText(m)}
          </Text>
          {m.entered && data.canEdit ? (
            <>
              <TextInput
                testID={`goal-number-${m.id}`}
                accessibilityLabel={`${GOALS_COPY.enterLabel}: ${m.name}`}
                placeholder={GOALS_COPY.enterLabel}
                placeholderTextColor={colors.gray600}
                style={styles.input}
                keyboardType="numbers-and-punctuation"
                value={s.numbers[m.id] ?? ''}
                onChangeText={(text) => s.setNumber(m.id, text)}
              />
              <Button
                label={GOALS_COPY.enter}
                testID={`goal-enter-${m.id}`}
                disabled={s.busy}
                onPress={() => void s.enterNumber(m)}
              />
              {s.notANumber === m.id ? (
                <Text style={styles.problem}>{GOALS_COPY.notANumber}</Text>
              ) : null}
            </>
          ) : null}
        </View>
      ))}
    </View>
  );
}

/**
 * The goals of a project created with the self-running option, with the same parts and
 * values as on web. Renders nothing for any other project.
 */
export default function ProjectGoalsSection({
  project,
  revision,
  onSessionStarted,
}: {
  project: { id: string; autonomy?: unknown };
  /** The project list. A new one means something changed on the server. */
  revision?: unknown;
  onSessionStarted?: (session: GoalsSession) => void;
}) {
  const s = useProjectGoals(source, project, revision, onSessionStarted);
  useVisibleIntervalRefresh(s.reload, GOALS_REFRESH_MS, { enabled: !!project.autonomy });
  if (!project.autonomy) return null;
  const { data } = s;
  const file = data?.document;
  return (
    <View style={styles.section} testID="project-goals">
      <Text style={styles.heading}>{GOALS_COPY.title}</Text>
      <Text style={styles.hint}>{GOALS_COPY.hint}</Text>
      <Text style={styles.hint}>{GOALS_COPY.fileHint}</Text>
      {!data && !s.failed ? <Text style={styles.hint}>Loading…</Text> : null}
      {!data && s.failed ? (
        <>
          <Text style={styles.problem}>{GOALS_COPY.loadFailed}</Text>
          <Button label="Try again" testID="goals-retry" onPress={() => void s.reload()} />
        </>
      ) : null}
      {data && !data.canEdit ? (
        <Text style={styles.warn} testID="goals-read-only">
          {GOALS_COPY.readOnly}
        </Text>
      ) : null}
      {data?.pending ? (
        <>
          <Text style={styles.warn} testID="goals-pending">
            {data.pending.open ? GOALS_COPY.pendingOpen : GOALS_COPY.pendingShipping}
          </Text>
          <Button
            label={GOALS_COPY.openPending}
            testID="goals-open-pending"
            onPress={s.openPending}
          />
        </>
      ) : null}
      {s.problem ? (
        <Text style={styles.problem} testID="goals-problem">
          {s.problem}
        </Text>
      ) : null}
      {file?.parseError ? (
        <Text style={styles.problem} testID="goals-parse-error">
          {GOALS_COPY.parseFailed} {file.parseError}
        </Text>
      ) : null}
      {data && !file ? <Text style={styles.text}>{GOALS_COPY.noRepository}</Text> : null}
      {file && !file.version ? <Text style={styles.text}>{GOALS_COPY.missing}</Text> : null}
      {s.draft ? <GoalsForm s={s} /> : null}
      {!s.draft && file?.goals
        ? GOAL_TEXT_FIELDS.map(({ key, label }) => (
            <View key={key} style={styles.part} testID={`goals-${key}`}>
              <Text style={styles.title}>{label}</Text>
              <Text style={styles.text}>{file.goals![key] || GOALS_COPY.empty}</Text>
            </View>
          ))
        : null}
      {!s.draft && s.canEdit ? (
        <Button primary label={s.editLabel} testID="goals-edit" onPress={s.startEdit} />
      ) : null}
      {file?.goals ? <Measures s={s} /> : null}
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
  group: { gap: 10 },
  part: { gap: 4 },
  item: { gap: 6, paddingTop: 10, borderTopWidth: 1, borderTopColor: colors.gray800 },
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  title: { fontSize: 14, fontWeight: '600', color: colors.gray200 },
  name: { fontSize: 14, color: colors.gray200, flexShrink: 1 },
  value: { fontSize: 14, fontWeight: '600', color: colors.white },
  unreadable: { color: colors.amber400 },
  text: { fontSize: 13, color: colors.gray300 },
  hint: { fontSize: 12, color: colors.gray500 },
  warn: { fontSize: 12, color: colors.amber400 },
  problem: { fontSize: 12, color: colors.red400 },
  input: {
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    fontSize: 14,
    color: colors.gray200,
    backgroundColor: colors.gray900,
  },
  multiline: { minHeight: 80, textAlignVertical: 'top' },
  option: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
    backgroundColor: colors.gray700,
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

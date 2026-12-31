import React, { type ReactNode } from 'react';
import { StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import {
  LAUNCH_CHOICE_COPY,
  LAUNCH_LEVELS,
  LAUNCH_MODES,
  launchCapsProblem,
  launchSizeLabel,
  launchSizeText,
  type LaunchChoice,
  type LaunchNotice,
  type LaunchOptionsWire,
} from '@shared/utils/launchChoice';
import { colors } from '../theme/colors';

function Option({
  selected,
  label,
  description,
  onPress,
  testID,
}: {
  selected: boolean;
  label: string;
  description: string;
  onPress: () => void;
  testID: string;
}) {
  return (
    <TouchableOpacity
      onPress={onPress}
      style={[styles.option, selected && styles.optionSelected]}
      testID={testID}
      accessibilityRole="radio"
      accessibilityState={{ checked: selected }}
    >
      <View style={styles.flex}>
        <Text style={styles.optionLabel}>{label}</Text>
        <Text style={styles.hint}>{description}</Text>
      </View>
      {selected ? <Text style={styles.check}>✓</Text> : null}
    </TouchableOpacity>
  );
}

/** Tells a person that the Hub has not confirmed a launch, as on the web. */
export function LaunchOfferNotice({
  notice,
  onRetry,
  onBuild,
  onCancel,
}: {
  notice: LaunchNotice | null;
  onRetry: () => void;
  onBuild: () => void;
  onCancel: () => void;
}) {
  if (!notice) return null;
  const button = (label: string, onPress: () => void, testID: string) => (
    <TouchableOpacity
      onPress={onPress}
      style={styles.noticeButton}
      testID={testID}
      accessibilityRole="button"
    >
      <Text style={styles.noticeButtonText}>{label}</Text>
    </TouchableOpacity>
  );
  return (
    <View style={styles.notice}>
      <Text
        style={styles.noticeText}
        accessibilityRole={notice.retry || notice.decide ? 'alert' : undefined}
        testID="launch-notice"
      >
        {notice.text}
      </Text>
      {notice.retry ? button(LAUNCH_CHOICE_COPY.retry, onRetry, 'launch-notice-retry') : null}
      {notice.decide ? (
        <>
          {button(LAUNCH_CHOICE_COPY.buildInstead, onBuild, 'launch-notice-build')}
          {button(LAUNCH_CHOICE_COPY.cancel, onCancel, 'launch-notice-cancel')}
        </>
      ) : null}
    </View>
  );
}

/** Build it with me, or launch it for me, as on the web. */
export default function LaunchChoiceStep({
  choice,
  options,
  notice,
  onChange,
}: {
  choice: LaunchChoice;
  /** Null while the Hub has not confirmed a launch. `notice` then takes the place of its settings. */
  options: LaunchOptionsWire | null;
  notice: ReactNode;
  onChange: (patch: Partial<LaunchChoice>) => void;
}) {
  const problem = launchCapsProblem(choice);
  const sizeGone = !options?.sizes.some(({ name }) => name === choice.size);
  const amount = (field: 'daily' | 'monthly' | 'total', label: string) => (
    <View>
      <Text style={styles.fieldLabel}>{label}</Text>
      <TextInput
        value={choice[field]}
        onChangeText={(text: string) => onChange({ [field]: text })}
        keyboardType="decimal-pad"
        placeholder="$"
        placeholderTextColor={colors.gray600}
        accessibilityLabel={label}
        style={styles.input}
        testID={`launch-cap-${field}`}
      />
    </View>
  );

  return (
    <View testID="launch-choice">
      <Text style={styles.title}>{LAUNCH_CHOICE_COPY.title}</Text>
      <Text style={styles.onlyNow} testID="launch-only-now">
        {LAUNCH_CHOICE_COPY.onlyNow}
      </Text>
      {LAUNCH_MODES.map(({ mode, label, description }) => (
        <Option
          key={mode}
          label={label}
          description={description}
          selected={choice.mode === mode}
          onPress={() => onChange({ mode })}
          testID={`launch-mode-${mode}`}
        />
      ))}

      {choice.mode === 'launch' && !options ? notice : null}
      {choice.mode === 'launch' && options ? (
        <>
          <Text style={styles.heading}>{LAUNCH_CHOICE_COPY.levelTitle}</Text>
          {LAUNCH_LEVELS.map(({ level, label, description }) => (
            <Option
              key={level}
              label={label}
              description={description}
              selected={choice.level === level}
              onPress={() => onChange({ level })}
              testID={`launch-level-${level}`}
            />
          ))}
          <Text style={styles.hint} testID="launch-asks">
            {`${LAUNCH_CHOICE_COPY.asksTitle} ${options.alwaysAsk.map(({ label }) => label).join(', ')}.`}
          </Text>
          <Text style={styles.hint}>{LAUNCH_CHOICE_COPY.ownerNote}</Text>

          <Text style={styles.heading}>{LAUNCH_CHOICE_COPY.sizeTitle}</Text>
          <Text style={[styles.hint, styles.below]}>{LAUNCH_CHOICE_COPY.sizeHint}</Text>
          {options.sizes.map((size) => (
            <Option
              key={size.name}
              label={launchSizeLabel(size)}
              description={launchSizeText(size)}
              selected={choice.size === size.name}
              onPress={() => onChange({ size: size.name })}
              testID={`launch-size-${size.name}`}
            />
          ))}
          {sizeGone ? (
            <Text style={styles.problem} accessibilityRole="alert" testID="launch-size-problem">
              {LAUNCH_CHOICE_COPY.sizeGone}
            </Text>
          ) : null}
          <Text style={styles.hint}>{LAUNCH_CHOICE_COPY.hostingCost}</Text>

          <Text style={styles.heading}>{LAUNCH_CHOICE_COPY.capsTitle}</Text>
          <Text style={styles.hint}>{LAUNCH_CHOICE_COPY.capsHint}</Text>
          {amount('daily', LAUNCH_CHOICE_COPY.dailyLabel)}
          {amount('monthly', LAUNCH_CHOICE_COPY.monthlyLabel)}
          {amount('total', LAUNCH_CHOICE_COPY.totalLabel)}
          <Text style={styles.hint}>{LAUNCH_CHOICE_COPY.totalHint}</Text>
          {problem ? (
            <Text style={styles.problem} accessibilityRole="alert" testID="launch-caps-problem">
              {problem}
            </Text>
          ) : null}
        </>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  title: { color: colors.white, fontSize: 20, fontWeight: '700', marginBottom: 5 },
  onlyNow: { color: colors.amber400, fontSize: 13, lineHeight: 19, marginBottom: 14 },
  heading: {
    color: colors.gray200,
    fontSize: 14,
    fontWeight: '600',
    marginTop: 20,
    marginBottom: 8,
  },
  option: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    marginBottom: 8,
    padding: 13,
    borderRadius: 9,
    borderWidth: 1,
    borderColor: colors.gray700,
    backgroundColor: colors.gray900,
  },
  optionSelected: { borderColor: colors.emerald500, backgroundColor: colors.emerald900_40 },
  optionLabel: { color: colors.white, fontSize: 14, fontWeight: '600' },
  check: { color: colors.emerald400, fontSize: 17, marginLeft: 8 },
  hint: { color: colors.gray400, fontSize: 12, lineHeight: 17, marginTop: 3 },
  below: { marginBottom: 8 },
  fieldLabel: { color: colors.gray400, fontSize: 12, marginTop: 12, marginBottom: 6 },
  input: {
    color: colors.gray100,
    backgroundColor: colors.gray900,
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 14,
  },
  problem: { color: colors.red400, fontSize: 12, marginTop: 8 },
  notice: {
    marginTop: 14,
    padding: 12,
    gap: 9,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: colors.amber400,
    backgroundColor: colors.amber900_40,
  },
  noticeText: { color: colors.gray200, fontSize: 13, lineHeight: 19 },
  noticeButton: {
    alignSelf: 'flex-start',
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 6,
    backgroundColor: colors.gray700,
  },
  noticeButtonText: { color: colors.white, fontSize: 12, fontWeight: '600' },
});

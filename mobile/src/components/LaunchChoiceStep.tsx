import React from 'react';
import { StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import {
  LAUNCH_CHOICE_COPY,
  LAUNCH_LEVELS,
  LAUNCH_MODES,
  launchCapsProblem,
  launchSizeLabel,
  launchSizeText,
  type LaunchChoice,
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

/** Build it with me, or launch it for me, as on the web. */
export default function LaunchChoiceStep({
  choice,
  options,
  onChange,
}: {
  choice: LaunchChoice;
  options: LaunchOptionsWire;
  onChange: (patch: Partial<LaunchChoice>) => void;
}) {
  const problem = launchCapsProblem(choice);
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

      {choice.mode === 'launch' ? (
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
});

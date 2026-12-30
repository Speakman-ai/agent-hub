import React, { useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { colors } from '../theme/colors';

export interface PickerOption {
  value: string;
  label: string;
}

/** A dropdown: shows the chosen option, and the choices below it while open. */
export default function OptionPicker({
  label,
  value,
  options,
  onChange,
  disabled = false,
  testID,
}: {
  /** Names the control for screen readers. */
  label: string;
  value: string;
  options: PickerOption[];
  onChange: (value: string) => void;
  disabled?: boolean;
  testID: string;
}) {
  const [open, setOpen] = useState(false);
  const chosen = options.find((option) => option.value === value)?.label ?? '';
  const expanded = open && !disabled;
  return (
    <View style={styles.wrap}>
      <TouchableOpacity
        testID={testID}
        accessibilityRole="button"
        accessibilityLabel={`${label}: ${chosen}`}
        accessibilityState={{ expanded, disabled }}
        disabled={disabled}
        onPress={() => setOpen(!expanded)}
        style={[styles.button, disabled && styles.disabled]}
      >
        <Text style={styles.value} numberOfLines={1}>
          {chosen}
        </Text>
        <Text style={styles.chevron}>{expanded ? '\u25B4' : '\u25BE'}</Text>
      </TouchableOpacity>
      {expanded ? (
        <View style={styles.menu} accessibilityRole="radiogroup" accessibilityLabel={label}>
          {options.map((option) => {
            const checked = option.value === value;
            return (
              <TouchableOpacity
                key={option.value}
                testID={`${testID}-${option.value || 'none'}`}
                accessibilityRole="radio"
                accessibilityState={{ checked }}
                onPress={() => {
                  setOpen(false);
                  if (!checked) onChange(option.value);
                }}
                style={styles.option}
              >
                <Text style={[styles.optionText, checked && styles.checked]}>{option.label}</Text>
              </TouchableOpacity>
            );
          })}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { gap: 4 },
  button: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 8,
    backgroundColor: colors.gray900,
    paddingHorizontal: 12,
    paddingVertical: 9,
  },
  disabled: { opacity: 0.5 },
  value: { flex: 1, color: colors.gray200, fontSize: 14 },
  chevron: { color: colors.gray400, fontSize: 12 },
  menu: {
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 8,
    backgroundColor: colors.gray900,
  },
  option: { paddingHorizontal: 12, paddingVertical: 10 },
  optionText: { color: colors.gray300, fontSize: 14 },
  checked: { color: colors.white, fontWeight: '600' },
});

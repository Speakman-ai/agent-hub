import React, { useState } from 'react';
import { StyleSheet, Switch, Text, TouchableOpacity, View } from 'react-native';
import {
  ACCEPTANCE_CASES_APPROVAL_SETTING,
  ACCEPTANCE_CASES_SETTING,
  CASE_APPROVAL_LABELS,
} from '@shared/utils/acceptanceCaseReview';
import {
  ACCEPTANCE_CASE_APPROVALS,
  acceptanceCaseSettings,
  type AcceptanceCaseProjectSettings,
} from '@shared/utils/acceptanceCases';
import { colors } from '../../theme/colors';

/**
 * Mobile mirror of the web `AcceptanceCasesSettings`. `onSave` receives the
 * project PATCH body and throws on a server error, which renders inline.
 */
export default function AcceptanceCasesSection({
  project,
  onSave,
}: {
  project: AcceptanceCaseProjectSettings | null | undefined;
  onSave: (patch: AcceptanceCaseProjectSettings) => Promise<unknown>;
}) {
  const { on, approval } = acceptanceCaseSettings(project);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async (patch: AcceptanceCaseProjectSettings) => {
    setSaving(true);
    setError(null);
    try {
      await onSave(patch);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <View style={styles.section} testID="acceptance-cases-settings">
      <View style={styles.row}>
        <Text style={styles.title}>{ACCEPTANCE_CASES_SETTING.label}</Text>
        <Switch
          value={on}
          disabled={saving}
          accessibilityLabel={ACCEPTANCE_CASES_SETTING.label}
          onValueChange={(next) => void save({ acceptanceCases: next ? 'on' : 'off' })}
        />
      </View>
      <Text style={styles.hint}>{ACCEPTANCE_CASES_SETTING.hint}</Text>

      <Text style={styles.label}>{ACCEPTANCE_CASES_APPROVAL_SETTING.label}</Text>
      <View style={styles.options}>
        {ACCEPTANCE_CASE_APPROVALS.map((value) => {
          const selected = value === approval;
          return (
            <TouchableOpacity
              key={value}
              disabled={saving}
              onPress={() => {
                if (!selected) void save({ acceptanceCasesApproval: value });
              }}
              accessibilityRole="radio"
              accessibilityLabel={CASE_APPROVAL_LABELS[value]}
              accessibilityState={{ selected }}
              style={[styles.option, selected && styles.optionOn]}
            >
              <Text style={[styles.optionText, selected && styles.optionTextOn]}>
                {CASE_APPROVAL_LABELS[value]}
              </Text>
            </TouchableOpacity>
          );
        })}
      </View>
      <Text style={styles.hint}>{ACCEPTANCE_CASES_APPROVAL_SETTING.hint}</Text>
      {error ? (
        <Text style={styles.error} accessibilityRole="alert">
          {error}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  section: { marginTop: 24, paddingTop: 16, borderTopWidth: 1, borderTopColor: colors.gray800 },
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 },
  title: { flex: 1, fontSize: 16, fontWeight: '600', color: colors.white },
  hint: { fontSize: 12, color: colors.gray500, marginTop: 4 },
  label: { fontSize: 13, color: colors.gray300, marginTop: 14, marginBottom: 6 },
  options: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  option: {
    paddingVertical: 8,
    paddingHorizontal: 10,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: colors.gray700,
    backgroundColor: colors.gray900,
  },
  optionOn: { borderColor: colors.emerald600, backgroundColor: colors.emerald900_40 },
  optionText: { fontSize: 13, color: colors.gray200 },
  optionTextOn: { color: colors.emerald300 },
  error: { fontSize: 12, color: colors.red400, marginTop: 8 },
});

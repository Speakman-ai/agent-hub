import React, { useEffect, useState } from 'react';
import { StyleSheet, Switch, Text, TextInput, View } from 'react-native';
import { colors } from '../../theme/colors';

export const DEFAULT_REFLECTOR_DAILY_CAP = 3;
export const MAX_REFLECTOR_DAILY_CAP = 50;

interface Props {
  project: any;
  saving: boolean;
  saveField: (patch: Record<string, unknown>) => Promise<void>;
}

/**
 * Project toggle for the reflector: after a failed Finalize run, a
 * separate run may propose one skill lesson for review. Off by default, with a
 * per-day cap on reflector runs.
 */
export default function ReflectorSection({ project, saving, saveField }: Props) {
  const enabled = project?.reflector?.enabled === true;
  const savedCap: number = project?.reflector?.dailyCap ?? DEFAULT_REFLECTOR_DAILY_CAP;
  const [cap, setCap] = useState(String(savedCap));

  useEffect(() => {
    setCap(String(savedCap));
  }, [project?.id, savedCap]);

  if (!project) return null;

  const commitCap = () => {
    const n = Number(cap);
    if (!Number.isInteger(n) || n < 1 || n > MAX_REFLECTOR_DAILY_CAP) {
      setCap(String(savedCap));
      return;
    }
    if (n !== savedCap) void saveField({ reflector: { dailyCap: n } });
  };

  return (
    <View>
      <View style={styles.toggleRow}>
        <View style={styles.toggleTextCol}>
          <Text style={styles.toggleTitle}>Reflect on failed sessions</Text>
          <Text style={styles.toggleDesc}>
            When Finalize fix rounds make no progress or a review finding keeps coming back, a
            separate run reads the session and may propose one skill lesson. It waits under Pending
            lessons on the Skills screen until a person approves it. When QA failures, review
            findings, your corrections in chat, escaped defects or tool errors repeat, it proposes a
            check instead, under Proposed checks. For that it keeps the sentences in which you
            correct an agent for 30 days. Turning this off deletes them. Off by default.
          </Text>
        </View>
        <Switch
          testID={`project-reflector-${project.id}`}
          value={enabled}
          disabled={saving}
          onValueChange={(next: boolean) => saveField({ reflector: { enabled: next } })}
          trackColor={{ true: colors.emerald600, false: colors.gray600 }}
        />
      </View>
      {enabled && (
        <View style={styles.capRow}>
          <Text style={styles.capLabel}>Reflector runs per day</Text>
          <TextInput
            testID={`project-reflector-cap-${project.id}`}
            accessibilityLabel="Reflector runs per day"
            style={styles.capInput}
            value={cap}
            editable={!saving}
            keyboardType="number-pad"
            onChangeText={setCap}
            onBlur={commitCap}
            onSubmitEditing={commitCap}
          />
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  toggleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    marginTop: 16,
  },
  toggleTextCol: { flex: 1 },
  toggleTitle: { fontSize: 14, color: colors.gray200 },
  toggleDesc: { fontSize: 12, color: colors.gray500, marginTop: 2 },
  capRow: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 8 },
  capLabel: { fontSize: 12, color: colors.gray400 },
  capInput: {
    backgroundColor: colors.gray900,
    color: colors.gray200,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: colors.gray800,
    paddingHorizontal: 8,
    paddingVertical: 4,
    minWidth: 56,
    fontSize: 12,
  },
});

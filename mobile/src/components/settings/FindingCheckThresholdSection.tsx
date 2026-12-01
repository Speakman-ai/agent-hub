import React, { useEffect, useState } from 'react';
import { Alert, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import {
  DEFAULT_FINDING_CHECK_THRESHOLD,
  normalizeFindingCheckThreshold,
} from '@shared/utils/correctionCheck';
import { api } from '../../utils/api';
import { colors } from '../../theme/colors';

/**
 * Project setting: separate sessions a reviewer finding pattern must come up
 * in before Finalize suggests turning it into a check.
 */
export default function FindingCheckThresholdSection({ projectId }: { projectId: string }) {
  const [stored, setStored] = useState(DEFAULT_FINDING_CHECK_THRESHOLD);
  const [draft, setDraft] = useState(String(DEFAULT_FINDING_CHECK_THRESHOLD));
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let alive = true;
    (api.getFindingCheckSettings(projectId) as Promise<any>)
      .then((res) => {
        if (!alive || typeof res?.threshold !== 'number') return;
        setStored(res.threshold);
        setDraft(String(res.threshold));
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [projectId]);

  const parsed = normalizeFindingCheckThreshold(draft);
  const dirty = parsed != null && parsed !== stored;

  const save = async () => {
    if (parsed == null) return;
    setSaving(true);
    try {
      const res: any = await api.setFindingCheckThreshold(projectId, parsed);
      setStored(res.threshold);
      setDraft(String(res.threshold));
    } catch (e: any) {
      Alert.alert('Could not save', e?.message || 'Try again.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <View style={styles.row}>
      <View style={styles.textCol}>
        <Text style={styles.title}>Suggest a check after repeated findings</Text>
        <Text style={styles.desc}>
          When the reviewer raises the same kind of finding in this many separate sessions, Finalize
          suggests turning it into a check. Default {DEFAULT_FINDING_CHECK_THRESHOLD}.
        </Text>
      </View>
      <TextInput
        testID={`project-finding-check-threshold-${projectId}`}
        style={styles.input}
        value={draft}
        onChangeText={setDraft}
        keyboardType="number-pad"
        accessibilityLabel="Sessions before a check is suggested"
      />
      <TouchableOpacity
        testID={`project-finding-check-threshold-save-${projectId}`}
        style={[styles.saveBtn, (saving || !dirty) && styles.saveBtnDisabled]}
        disabled={saving || !dirty}
        onPress={save}
      >
        <Text style={styles.saveBtnText}>Save</Text>
      </TouchableOpacity>
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 16 },
  textCol: { flex: 1 },
  title: { fontSize: 14, color: colors.gray200 },
  desc: { fontSize: 12, color: colors.gray500, marginTop: 2 },
  input: {
    width: 52,
    backgroundColor: colors.gray900,
    color: colors.gray200,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: colors.gray800,
    paddingHorizontal: 8,
    paddingVertical: 6,
    fontSize: 14,
    textAlign: 'center',
  },
  saveBtn: {
    backgroundColor: colors.blue600,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 7,
  },
  saveBtnDisabled: { opacity: 0.5 },
  saveBtnText: { color: colors.white, fontSize: 12, fontWeight: '600' },
});

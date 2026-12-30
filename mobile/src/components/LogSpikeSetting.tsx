/** When a known log issue counts as spiking, on the Sources tab of the Logs screen. */
import React, { useEffect, useState } from 'react';
import { Alert, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import {
  LOG_SPIKE_FACTOR,
  LOG_SPIKE_WINDOW_MINUTES,
  parseSpikeThreshold,
} from '@shared/utils/logIssueSignal';
import { colors } from '../theme/colors';
import { api } from '../utils/api';

export function LogSpikeSetting({ projectId }: { projectId: string }) {
  const [stored, setStored] = useState<number | null>(null);
  const [text, setText] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let current = true;
    api
      .getLogSettings(projectId)
      .then(({ spikeThreshold }) => {
        if (!current) return;
        setStored(spikeThreshold);
        setText(String(spikeThreshold));
      })
      .catch(() => {});
    return () => {
      current = false;
    };
  }, [projectId]);

  const value = parseSpikeThreshold(text);
  const save = async () => {
    if (value === null) return;
    setSaving(true);
    try {
      await api.updateLogSettings(projectId, { spikeThreshold: value });
      setStored(value);
    } catch (err) {
      Alert.alert('Logs', err instanceof Error ? err.message : 'Could not save the threshold');
    } finally {
      setSaving(false);
    }
  };

  if (stored === null) return null;
  return (
    <LogSpikeForm
      text={text}
      onChangeText={setText}
      canSave={!saving && value !== null && value !== stored}
      onSave={() => void save()}
    />
  );
}

export function LogSpikeForm({
  text,
  onChangeText,
  canSave,
  onSave,
}: {
  text: string;
  onChangeText: (text: string) => void;
  canSave: boolean;
  onSave: () => void;
}) {
  return (
    <View>
      <Text style={styles.title}>Error spikes</Text>
      <Text style={styles.hint}>
        A known issue spikes when it has at least this many errors in {LOG_SPIKE_WINDOW_MINUTES}{' '}
        minutes and {LOG_SPIKE_FACTOR} times as many as usual. A spike goes on the issue's card when
        log issues file cards.
      </Text>
      <View style={styles.row}>
        <TextInput
          style={styles.input}
          value={text}
          onChangeText={onChangeText}
          keyboardType="number-pad"
          accessibilityLabel={`Errors in ${LOG_SPIKE_WINDOW_MINUTES} minutes`}
          testID="logs-spike-threshold"
        />
        <TouchableOpacity
          disabled={!canSave}
          onPress={onSave}
          style={[styles.button, !canSave && styles.disabled]}
          testID="logs-spike-save"
        >
          <Text style={styles.buttonText}>Save</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  title: { fontSize: 16, fontWeight: '600', color: colors.white, marginTop: 16, marginBottom: 6 },
  hint: { fontSize: 12, color: colors.gray500, marginBottom: 8 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  input: {
    backgroundColor: colors.gray900,
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 8,
    padding: 10,
    color: colors.white,
    fontSize: 14,
    minWidth: 100,
  },
  button: {
    backgroundColor: colors.emerald800_50,
    paddingVertical: 12,
    paddingHorizontal: 16,
    borderRadius: 8,
  },
  buttonText: { color: colors.emerald400, fontWeight: '600' },
  disabled: { opacity: 0.5 },
});

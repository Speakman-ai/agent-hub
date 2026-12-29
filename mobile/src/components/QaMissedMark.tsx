import React, { useState } from 'react';
import { StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { canMarkQaMiss, type QaHistoryEntry } from '@shared/utils/qaHistory';
import { QA_MISS_NOTE_MAX, QA_REPORT_TEXT as TEXT } from '@shared/utils/qaReport';
import { colors } from '../theme/colors';
import { api } from '../utils/api';
import { formatDateTime } from '../utils/time';

/** "QA missed this" on a change: mark it with a note, or undo that. */
export default function QaMissedMark({
  projectId,
  entry,
  onChanged,
}: {
  projectId: string;
  entry: QaHistoryEntry;
  /** Settles once the change is read again. */
  onChanged: () => Promise<unknown>;
}) {
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const { missed } = entry;
  if (!missed && !canMarkQaMiss(entry)) return null;

  const save = async (request: () => Promise<unknown>) => {
    setBusy(true);
    setFailed(false);
    try {
      await request();
      await onChanged();
      setNote(null);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  const press = (label: string, onPress: () => void) => (
    <TouchableOpacity
      accessibilityRole="button"
      accessibilityState={{ disabled: busy }}
      disabled={busy}
      onPress={onPress}
      style={styles.button}
    >
      <Text style={[styles.buttonText, busy && styles.busy]}>{label}</Text>
    </TouchableOpacity>
  );

  return (
    <View testID="qa-missed">
      {missed ? (
        <View style={styles.marked}>
          <Text style={styles.markedTitle}>{TEXT.marked}</Text>
          {missed.note ? <Text style={styles.note}>{missed.note}</Text> : null}
          <Text style={styles.muted}>{TEXT.by(missed.by, formatDateTime(missed.at))}</Text>
          {press(TEXT.undo, () => void save(() => api.clearQaMissed(projectId, entry.id)))}
        </View>
      ) : note === null ? (
        press(TEXT.mark, () => setNote(''))
      ) : (
        <View style={styles.form}>
          <Text style={styles.muted}>{TEXT.markHelp}</Text>
          <TextInput
            value={note}
            onChangeText={setNote}
            maxLength={QA_MISS_NOTE_MAX}
            multiline
            placeholder={TEXT.note}
            placeholderTextColor={colors.gray500}
            accessibilityLabel={TEXT.note}
            style={styles.input}
          />
          <View style={styles.actions}>
            {press(TEXT.save, () => void save(() => api.markQaMissed(projectId, entry.id, note)))}
            {press(TEXT.cancel, () => setNote(null))}
          </View>
        </View>
      )}
      {failed ? (
        <Text style={styles.error} accessibilityRole="alert">
          {TEXT.markFailed}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  marked: {
    padding: 10,
    borderWidth: 1,
    borderColor: 'rgba(146, 64, 14, 0.5)',
    backgroundColor: 'rgba(69, 26, 3, 0.2)',
    borderRadius: 6,
  },
  markedTitle: { fontSize: 13, lineHeight: 19, fontWeight: '500', color: '#fde68a' },
  note: { fontSize: 13, lineHeight: 19, color: '#fde68a' },
  muted: { fontSize: 12, lineHeight: 17, color: colors.gray400 },
  form: { gap: 8 },
  input: {
    minHeight: 80,
    padding: 10,
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 8,
    backgroundColor: colors.gray950,
    fontSize: 14,
    color: colors.gray100,
    textAlignVertical: 'top',
  },
  actions: { flexDirection: 'row', gap: 20 },
  button: { minHeight: 44, justifyContent: 'center', alignSelf: 'flex-start' },
  buttonText: { fontSize: 13, color: colors.blue400 },
  busy: { opacity: 0.5 },
  error: { fontSize: 13, lineHeight: 19, color: colors.red400 },
});

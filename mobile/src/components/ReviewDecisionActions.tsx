import React, { useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import type { ReviewDecision } from '@shared/utils/finalizeTimeline';
import { api } from '../utils/api';
import { colors } from '../theme/colors';

/** The ways on from a review that waits for a person, as buttons. */
export default function ReviewDecisionActions({ decision }: { decision: ReviewDecision }) {
  const [chosen, setChosen] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { kind, sessionId, runId } = decision;
  const options =
    decision.kind === 'stuck-review'
      ? decision.options.map((o) => ({
          ...o,
          send: () => api.chooseStuckReview(sessionId, runId, o.choice),
        }))
      : decision.options.map((o) => ({
          ...o,
          send: () => api.ruleOnDispute(sessionId, runId, o.choice),
        }));
  const done = options.find((o) => o.choice === (decision.choice ?? chosen));
  if (done) return <Text style={styles.text}>{done.doneText}</Text>;
  const choose = async (option: (typeof options)[number]) => {
    setBusy(true);
    setError(null);
    try {
      await option.send();
      setChosen(option.choice);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'That did not work. Try again.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <View style={styles.wrap}>
      <View style={styles.row}>
        {options.map((c) => (
          <TouchableOpacity
            key={c.choice}
            disabled={busy}
            onPress={() => void choose(c)}
            style={[styles.button, busy && styles.busy]}
            accessibilityRole="button"
            testID={`${kind}-${c.choice}`}
          >
            <Text style={styles.label}>{c.label}</Text>
          </TouchableOpacity>
        ))}
      </View>
      {error ? <Text style={styles.error}>{error}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { marginTop: 8 },
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  button: {
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  busy: { opacity: 0.5 },
  label: { color: colors.gray200, fontSize: 13, fontWeight: '600' },
  text: { color: colors.gray300, fontSize: 12, marginTop: 8 },
  error: { color: colors.red400, fontSize: 12, marginTop: 6 },
});

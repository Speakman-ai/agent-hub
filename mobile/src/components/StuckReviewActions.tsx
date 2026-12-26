import React, { useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import {
  STUCK_REVIEW_CHOICES,
  stuckReviewChosenText,
  type StuckReviewChoice,
} from '@shared/utils/finalizeTimeline';
import { api } from '../utils/api';
import { colors } from '../theme/colors';

/** Ship with follow-up cards, or keep fixing: the two ways on from a stuck review. */
export default function StuckReviewActions({
  sessionId,
  runId,
  choice,
}: {
  sessionId: string;
  runId: string;
  choice: StuckReviewChoice | null;
}) {
  const [chosen, setChosen] = useState<StuckReviewChoice | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const done = choice ?? chosen;
  if (done) return <Text style={styles.text}>{stuckReviewChosenText(done)}</Text>;
  const choose = async (next: StuckReviewChoice) => {
    setBusy(true);
    setError(null);
    try {
      await api.chooseStuckReview(sessionId, runId, next);
      setChosen(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'That did not work. Try again.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <View style={styles.wrap}>
      <View style={styles.row}>
        {STUCK_REVIEW_CHOICES.map((c) => (
          <TouchableOpacity
            key={c.choice}
            disabled={busy}
            onPress={() => void choose(c.choice)}
            style={[styles.button, busy && styles.busy]}
            accessibilityRole="button"
            testID={`stuck-review-${c.choice}`}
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

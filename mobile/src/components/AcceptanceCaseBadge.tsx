import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { acceptanceCaseBadge } from '@shared/utils/acceptanceCaseReview';
import { colors } from '../theme/colors';

const TONES = {
  draft: { bg: colors.amber900_40, fg: colors.amber400 },
  approved: { bg: colors.emerald900_40, fg: colors.emerald300 },
  stale: { bg: 'rgba(249, 115, 22, 0.15)', fg: '#FDBA74' },
  waiting: { bg: 'rgba(244, 63, 94, 0.15)', fg: '#FDA4AF' },
};

/** State of a board card's acceptance cases. */
export default function AcceptanceCaseBadge({
  state,
  waiting = false,
}: {
  state: unknown;
  waiting?: boolean;
}) {
  const badge = acceptanceCaseBadge(state, waiting);
  if (!badge) return null;
  const tone = TONES[badge.tone];
  return (
    <View
      style={[styles.badge, { backgroundColor: tone.bg }]}
      accessibilityLabel={badge.title}
      testID="card-acceptance-cases-badge"
    >
      <Text style={[styles.text, { color: tone.fg }]}>{badge.label}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  badge: { borderRadius: 6, paddingHorizontal: 7, paddingVertical: 2 },
  text: { fontSize: 10, fontWeight: '500' },
});

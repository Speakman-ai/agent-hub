import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { SIGNAL_SOURCE_LABELS, signalSourceOf } from '@shared/utils/signals';
import { colors } from '../theme/colors';

/** The production signal source a board card was filed from. */
export default function SignalSourceBadge({ source }: { source: unknown }) {
  const known = signalSourceOf(source);
  if (!known) return null;
  return (
    <View
      style={styles.badge}
      accessibilityLabel={`Filed by the Hub from a production signal: ${SIGNAL_SOURCE_LABELS[known]}`}
      testID="signal-source-badge"
    >
      <Text style={styles.text}>{SIGNAL_SOURCE_LABELS[known]}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  badge: {
    borderRadius: 6,
    paddingHorizontal: 7,
    paddingVertical: 2,
    backgroundColor: colors.purple900_40,
  },
  text: { fontSize: 10, fontWeight: '500', color: colors.purple400 },
});

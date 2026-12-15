import React from 'react';
import { ScrollView, StyleSheet, Text, TouchableOpacity } from 'react-native';
import { colors } from '../theme/colors';

/**
 * Quick-reply chips from an `agenthub:suggest-replies` block (web twin:
 * client/src/components/SuggestedReplies.tsx). Tapping one sends its text.
 */
export default function SuggestedReplies({
  replies,
  onPick,
  agentColor,
}: {
  replies: readonly string[];
  onPick: (reply: string) => void;
  agentColor?: string | null;
}) {
  if (replies.length === 0) return null;
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      keyboardShouldPersistTaps="always"
      contentContainerStyle={styles.row}
      testID="suggested-replies"
      accessibilityLabel="Suggested replies"
    >
      {replies.map((reply) => (
        <TouchableOpacity
          key={reply}
          onPress={() => onPick(reply)}
          style={[styles.chip, agentColor ? { borderColor: `${agentColor}66` } : null]}
          accessibilityRole="button"
          accessibilityLabel={reply}
          testID="suggested-reply"
          activeOpacity={0.7}
        >
          <Text style={styles.chipText} numberOfLines={1}>
            {reply}
          </Text>
        </TouchableOpacity>
      ))}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  row: { gap: 8, paddingHorizontal: 12, paddingBottom: 8 },
  chip: {
    borderWidth: 1,
    borderColor: colors.gray700,
    backgroundColor: colors.gray800,
    borderRadius: 999,
    paddingHorizontal: 14,
    paddingVertical: 7,
  },
  chipText: { color: colors.white, fontSize: 14 },
});

import React from 'react';
import { ScrollView, StyleSheet } from 'react-native';
import { colors } from '../theme/colors';

/**
 * The expanded session Actions menu. Height-bounded and scrollable so the
 * stacked ship controls plus pane toggles never push the remaining rows and
 * the chat off a short screen.
 */
export default function SessionActionsMenuSheet({ children }: { children: React.ReactNode }) {
  return (
    <ScrollView
      style={styles.scroll}
      contentContainerStyle={styles.content}
      keyboardShouldPersistTaps="handled"
      nestedScrollEnabled
      testID="mobile-session-actions-menu"
    >
      {children}
    </ScrollView>
  );
}

export const styles = StyleSheet.create({
  scroll: {
    flexGrow: 0,
    maxHeight: '40%',
    borderBottomWidth: 1,
    borderBottomColor: colors.gray800,
    backgroundColor: colors.gray950,
  },
  content: {
    paddingHorizontal: 8,
    paddingBottom: 8,
    gap: 4,
  },
});

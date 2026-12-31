import React from 'react';
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';
import {
  MODULE_LOADING_LABELS,
  MODULE_UNFINISHED_LABELS,
  type ModuleKind,
} from '@shared/utils/unfinishedModule';
import { colors } from '../theme/colors';

/** Stands where an interactive card will be while the agent is still writing it. */
export function ModuleLoading({ module }: { module: ModuleKind }) {
  return (
    <View
      style={styles.loading}
      testID="module-loading"
      accessibilityRole="progressbar"
      accessibilityLabel={MODULE_LOADING_LABELS[module]}
    >
      <ActivityIndicator size="small" color={colors.gray500} />
      <Text style={styles.loadingText}>{MODULE_LOADING_LABELS[module]}</Text>
    </View>
  );
}

/** Replaces the raw half of a card whose reply stopped before it was finished. */
export function ModuleUnfinished({ module }: { module: ModuleKind }) {
  return (
    <Text style={styles.unfinished} testID="module-unfinished">
      {MODULE_UNFINISHED_LABELS[module]}
    </Text>
  );
}

const styles = StyleSheet.create({
  loading: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginTop: 6,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 8,
  },
  loadingText: { fontSize: 12, color: colors.gray400 },
  unfinished: { marginTop: 4, fontSize: 12, fontStyle: 'italic', color: colors.gray500 },
});

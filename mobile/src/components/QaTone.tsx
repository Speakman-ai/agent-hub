import React from 'react';
import { ActivityIndicator, StyleSheet, View } from 'react-native';
import type { FinalizeQaTone } from '@shared/utils/finalizeQaProgress';
import { colors } from '../theme/colors';
import AppIcon from './AppIcon';

export const QA_TONE_COLOR: Record<FinalizeQaTone, string> = {
  ok: colors.emerald300,
  bad: '#fca5a5',
  warn: '#fcd34d',
  active: colors.indigo300,
  idle: colors.gray400,
};
const TONE_ICON = {
  ok: 'checkmark-circle',
  bad: 'close-circle',
  warn: 'alert-circle',
  idle: 'time-outline',
} as const;

export function QaToneIcon({ tone }: { tone: FinalizeQaTone }) {
  return (
    <View style={styles.icon}>
      {tone === 'active' ? (
        <ActivityIndicator size="small" color={QA_TONE_COLOR.active} style={styles.spinner} />
      ) : (
        <AppIcon name={TONE_ICON[tone]} size={14} color={QA_TONE_COLOR[tone]} />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  icon: { width: 16, height: 17, alignItems: 'center', justifyContent: 'center' },
  spinner: { transform: [{ scale: 0.7 }] },
});

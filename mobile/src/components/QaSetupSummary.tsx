import React from 'react';
import { StyleSheet, Text, TouchableOpacity } from 'react-native';
import { useQaSetup, type QaUpdateSubscribe } from '@shared/hooks/useQaSetup';
import type { FinalizeQaSettings } from '@shared/utils/finalizeQa';
import { qaSetupSummaryLine, qaSetupView } from '@shared/utils/qaNextStep';
import { colors } from '../theme/colors';
import { api } from '../utils/api';

/** The project's QA level and next step in one line, for the QA screen. Tapping opens the settings. */
export default function QaSetupSummary({
  projectId,
  settings,
  subscribe,
  onOpenSettings,
}: {
  projectId: string;
  settings: FinalizeQaSettings | null | undefined;
  subscribe?: QaUpdateSubscribe;
  onOpenSettings: () => void;
}) {
  const refreshKey = `${settings?.mode}:${settings?.productionLikeData}`;
  const { data } = useQaSetup({ api, projectId, subscribe, refreshKey });
  const line =
    data && qaSetupSummaryLine(qaSetupView({ settings, ...data, mayStart: data.link.mayStart }));
  if (!line) return null;
  return (
    <TouchableOpacity
      accessibilityRole="button"
      accessibilityLabel={`${line}. Open settings`}
      onPress={onOpenSettings}
      style={styles.row}
      testID="qa-setup-summary"
    >
      <Text style={styles.text}>
        {line} <Text style={styles.link}>Open settings</Text>
      </Text>
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  row: { paddingHorizontal: 12, paddingBottom: 8 },
  text: { fontSize: 12, color: colors.gray400 },
  link: { color: colors.blue400 },
});

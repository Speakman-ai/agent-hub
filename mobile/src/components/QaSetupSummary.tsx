import React, { useEffect, useState } from 'react';
import { StyleSheet, Text, TouchableOpacity } from 'react-native';
import { useQaSetup } from '@shared/hooks/useQaSetup';
import type { FinalizeQaSettings } from '@shared/utils/finalizeQa';
import { qaSetupSummaryLine, qaSetupView } from '@shared/utils/qaNextStep';
import { useApp } from '../context/AppContext';
import { useEventsMissed } from '../hooks/useEventsMissed';
import { colors } from '../theme/colors';
import { api } from '../utils/api';

/** The project's QA level and next step in one line, for the QA screen. Tapping opens the settings. */
export default function QaSetupSummary({
  projectId,
  settings,
  onOpenSettings,
}: {
  projectId: string;
  settings: FinalizeQaSettings | null | undefined;
  onOpenSettings: () => void;
}) {
  const { subscribeQaUpdates } = useApp();
  const subscribeMissed = useEventsMissed();
  const [missed, setMissed] = useState(0);
  useEffect(() => subscribeMissed(() => setMissed((n) => n + 1)), [subscribeMissed]);
  const refreshKey = `${settings?.mode}:${settings?.productionLikeData}:${missed}`;
  const { data } = useQaSetup({ api, projectId, subscribe: subscribeQaUpdates, refreshKey });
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
  row: { minHeight: 44, justifyContent: 'center' },
  text: { fontSize: 12, lineHeight: 18, color: colors.gray400 },
  link: { color: colors.blue400 },
});

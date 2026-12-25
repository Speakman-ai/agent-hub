import React, { useCallback, useEffect, useRef, useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import type { FinalizeQaSetupWire } from '@shared/utils/finalizeQa';
import {
  FINALIZE_QA_GAP_FIXES,
  finalizeQaSetupSummary,
  type FinalizeQaSetupPage,
} from '@shared/utils/finalizeQaSettings';
import { api } from '../../utils/api';
import { colors } from '../../theme/colors';

/** Whether Finalize QA can run on the default branch, what is missing, and where to fix it. */
export default function FinalizeQaSetupStatus({
  projectId,
  refreshKey = 0,
  onOpenPage,
}: {
  projectId: string;
  /** Change it to check again, e.g. on return from a page that fixes a gap. */
  refreshKey?: number;
  onOpenPage: (page: FinalizeQaSetupPage) => void;
}) {
  const [setup, setSetup] = useState<FinalizeQaSetupWire | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // Only the latest check may write: a slow one can outlive a project switch.
  const latest = useRef(0);

  const check = useCallback(
    async (before?: () => Promise<unknown>) => {
      const mine = ++latest.current;
      setBusy(true);
      setError(null);
      try {
        await before?.();
        const next = await api.getFinalizeQaSetup(projectId);
        if (latest.current === mine) setSetup(next);
      } catch (e) {
        if (latest.current === mine) setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (latest.current === mine) setBusy(false);
      }
    },
    [projectId],
  );

  useEffect(() => setSetup(null), [projectId]);
  useEffect(() => {
    void check();
    return () => {
      latest.current += 1;
    };
  }, [check, refreshKey]);

  const ready = setup?.gaps.length === 0;
  const status = setup
    ? finalizeQaSetupSummary(setup)
    : busy
      ? 'Checking whether QA can run…'
      : 'Could not check whether QA can run.';

  return (
    <View style={styles.box} testID="finalize-qa-setup">
      <Text
        style={[styles.status, setup ? { color: ready ? colors.emerald400 : colors.amber400 } : {}]}
      >
        {status}
      </Text>
      {setup?.branch ? <Text style={styles.hint}>{`Checked on ${setup.branch}.`}</Text> : null}
      {setup?.gaps.map((gap) => (
        <View key={gap.code} style={styles.gap} testID={`finalize-qa-gap-${gap.code}`}>
          <Text style={styles.text}>{gap.message}</Text>
          {gap.code === 'preview_config_unreadable' && setup.configError ? (
            <Text style={styles.hint}>{setup.configError}</Text>
          ) : null}
          {FINALIZE_QA_GAP_FIXES[gap.code].map((fix) => (
            <TouchableOpacity
              key={fix.label}
              accessibilityRole="button"
              accessibilityLabel={fix.label}
              disabled={busy}
              onPress={() =>
                'page' in fix ? onOpenPage(fix.page) : void check(() => api.addQaAgent(projectId))
              }
              style={styles.linkRow}
            >
              <Text style={styles.link}>{fix.label}</Text>
            </TouchableOpacity>
          ))}
        </View>
      ))}
      {error ? (
        <Text style={styles.error} accessibilityRole="alert">
          {error}
        </Text>
      ) : null}
      <TouchableOpacity
        accessibilityRole="button"
        accessibilityLabel="Check again"
        disabled={busy}
        onPress={() => void check()}
        style={styles.linkRow}
      >
        <Text style={[styles.link, busy && styles.disabled]}>Check again</Text>
      </TouchableOpacity>
    </View>
  );
}

const styles = StyleSheet.create({
  box: {
    marginTop: 14,
    padding: 10,
    gap: 4,
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 8,
    backgroundColor: colors.gray900,
  },
  status: { fontSize: 13, color: colors.gray300 },
  text: { fontSize: 12, color: colors.gray300 },
  hint: { fontSize: 12, color: colors.gray500 },
  gap: { marginTop: 6 },
  linkRow: { alignSelf: 'flex-start', paddingVertical: 6 },
  link: { fontSize: 13, color: colors.blue400 },
  disabled: { opacity: 0.4 },
  error: { fontSize: 12, color: colors.red400 },
});

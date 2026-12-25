import React, { useCallback, useEffect, useRef, useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import {
  QA_READINESS_OVERRIDE_HINT,
  QA_READINESS_POLL_MS,
  qaReadinessStatusLine,
  type QaReadinessGap,
  type QaReadinessState,
} from '@shared/utils/qaReadiness';
import { api } from '../../utils/api';
import { colors } from '../../theme/colors';

/** Mobile mirror of the web `FinalizeQaRefusal`. */
export default function FinalizeQaRefusal({
  projectId,
  gap: refusedFor,
  busy,
  onTurnOn,
}: {
  projectId: string;
  gap: QaReadinessGap;
  busy: boolean;
  onTurnOn: (override: boolean) => void;
}) {
  const [state, setState] = useState<QaReadinessState | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Only the newest answer may write.
  const latest = useRef(0);

  const load = useCallback(
    async (before?: () => Promise<unknown>) => {
      const mine = ++latest.current;
      try {
        await before?.();
        const next = await api.getQaReadiness(projectId);
        if (latest.current !== mine) return;
        setState(next);
        setError(null);
      } catch (e) {
        if (latest.current === mine) setError(e instanceof Error ? e.message : String(e));
      }
    },
    [projectId],
  );

  useEffect(() => {
    void load();
    return () => {
      latest.current += 1;
    };
  }, [load]);

  const running = state?.running ?? null;
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => void load(), QA_READINESS_POLL_MS);
    return () => clearInterval(timer);
  }, [running, load]);

  const gap = state ? state.gap : refusedFor;
  const shown = running ?? state?.lastAttempt ?? null;
  const button = (label: string, onPress: () => void, disabled = false) => (
    <TouchableOpacity
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={disabled}
      onPress={onPress}
      style={[styles.button, disabled && styles.disabled]}
    >
      <Text style={styles.buttonText}>{label}</Text>
    </TouchableOpacity>
  );
  return (
    <View style={styles.box} testID="finalize-qa-refusal">
      {gap ? (
        <>
          <Text style={styles.warning}>{`QA is still off. ${gap.message}`}</Text>
          <Text style={styles.next}>{gap.nextStep}</Text>
        </>
      ) : (
        <Text style={styles.ok}>The readiness check passed. You can turn QA on now.</Text>
      )}
      {shown ? <Text style={styles.hint}>{qaReadinessStatusLine(shown)}</Text> : null}
      {error ? (
        <Text style={styles.error} accessibilityRole="alert">
          {error}
        </Text>
      ) : null}
      <View style={styles.buttons}>
        {running
          ? button('Cancel check', () => void load(() => api.cancelQaReadiness(projectId)))
          : button('Run readiness check', () => void load(() => api.startQaReadiness(projectId)))}
        {button(gap ? 'Turn on anyway' : 'Turn on QA', () => onTurnOn(gap !== null), busy)}
      </View>
      {gap ? <Text style={styles.hint}>{QA_READINESS_OVERRIDE_HINT}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  box: {
    marginTop: 12,
    padding: 10,
    gap: 6,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: colors.gray700,
    backgroundColor: colors.amber900_40,
  },
  warning: { fontSize: 13, color: colors.amber400 },
  ok: { fontSize: 13, color: colors.emerald300 },
  next: { fontSize: 13, color: colors.gray200 },
  hint: { fontSize: 12, color: colors.gray400 },
  error: { fontSize: 12, color: colors.red400 },
  buttons: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  button: {
    paddingVertical: 6,
    paddingHorizontal: 12,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: colors.gray700,
  },
  disabled: { opacity: 0.4 },
  buttonText: { fontSize: 13, color: colors.gray200 },
});

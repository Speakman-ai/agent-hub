import React, { useCallback, useEffect, useRef, useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { QA_SETUP_INTRO, qaTurnOnLine, type QaSetupState } from '@shared/utils/qaSetup';
import { api } from '../../utils/api';
import { colors } from '../../theme/colors';

/** Mobile mirror of the web `FinalizeQaGuidedSetup`. A new `refreshKey` reads the state again. */
export default function FinalizeQaGuidedSetup({
  projectId,
  onOpenSession,
  refreshKey,
}: {
  projectId: string;
  onOpenSession: (session: { sessionId: string; agentId?: string }) => void;
  refreshKey?: number;
}) {
  const [state, setState] = useState<QaSetupState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Only the newest answer may write.
  const latest = useRef(0);

  const load = useCallback(async (request: () => Promise<QaSetupState>) => {
    const mine = ++latest.current;
    try {
      const next = await request();
      if (latest.current !== mine) return;
      setState(next);
      setError(null);
    } catch (e) {
      if (latest.current === mine) setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    void load(() => api.getQaSetup(projectId));
    return () => {
      latest.current += 1;
    };
  }, [projectId, refreshKey, load]);

  const run = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const clear = () => void run(() => load(() => api.clearQaSetup(projectId)));
  const start = () => void run(async () => onOpenSession(await api.startQaSetup(projectId)));

  const button = (label: string, onPress: () => void) => (
    <TouchableOpacity
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={busy}
      onPress={onPress}
      style={[styles.button, busy && styles.disabled]}
    >
      <Text style={styles.buttonText}>{label}</Text>
    </TouchableOpacity>
  );
  const { notApplicable, turnOn } = state ?? { notApplicable: null, turnOn: null };
  return (
    <View style={styles.box} testID="finalize-qa-guided-setup">
      {notApplicable ? (
        <>
          <Text style={styles.line}>
            {`QA does not apply to this project. ${notApplicable.reason}`}
          </Text>
          <View style={styles.buttons}>{button('It does apply', clear)}</View>
        </>
      ) : (
        <>
          <Text style={styles.hint}>{QA_SETUP_INTRO}</Text>
          <View style={styles.buttons}>{button(busy ? 'Starting…' : 'Set up QA', start)}</View>
        </>
      )}
      {turnOn ? (
        <>
          <Text style={turnOn.status === 'failed' ? styles.warning : styles.line}>
            {qaTurnOnLine(turnOn)}
          </Text>
          <View style={styles.buttons}>
            {turnOn.sessionName
              ? button('Open session', () =>
                  onOpenSession({
                    sessionId: turnOn.sessionId,
                    agentId: turnOn.agentId ?? undefined,
                  }),
                )
              : null}
            {button(turnOn.status === 'failed' ? 'Dismiss' : 'Cancel', clear)}
          </View>
        </>
      ) : null}
      {error ? (
        <Text style={styles.error} accessibilityRole="alert">
          {error}
        </Text>
      ) : null}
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
  },
  line: { fontSize: 13, color: colors.gray200 },
  warning: { fontSize: 13, color: colors.amber400 },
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

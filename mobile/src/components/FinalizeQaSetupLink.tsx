import React, { useEffect, useRef, useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { QA_SETUP_EVENT_ACTION, QA_SETUP_LINK_TEXT } from '@shared/utils/qaSetup';
import { useApp } from '../context/AppContext';
import { colors } from '../theme/colors';
import { api } from '../utils/api';

/** "Set up QA" after a skipped QA stage, for people who may start it, until hidden for the project. */
export default function FinalizeQaSetupLink({
  projectId,
  onOpenSession,
}: {
  projectId: string;
  onOpenSession?: (agentId: string, sessionId: string) => void;
}) {
  const { subscribeQaUpdates } = useApp();
  const [offeredFor, setOfferedFor] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(0);

  useEffect(() => {
    const load = async () => {
      const mine = ++latest.current;
      // Not knowing means not offering it.
      const link = await api.getQaSetupLink(projectId).catch(() => null);
      if (latest.current === mine) setOfferedFor(link?.offered ? projectId : null);
    };
    void load();
    const stop = subscribeQaUpdates?.(
      (event: { projectId?: string | null; action?: string | null }) => {
        if (event.projectId === projectId && event.action === QA_SETUP_EVENT_ACTION) void load();
      },
    );
    return () => {
      latest.current += 1;
      stop?.();
    };
  }, [projectId, subscribeQaUpdates]);

  if (offeredFor !== projectId) return null;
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
  const start = async () => {
    const { agentId, sessionId } = await api.startQaSetup(projectId);
    onOpenSession?.(agentId, sessionId);
  };
  const hide = async () => {
    await api.setQaSetupLinkHidden(projectId, true);
    latest.current += 1;
    setOfferedFor(null);
  };
  const link = (label: string, work: () => Promise<unknown>, quiet = false) => (
    <TouchableOpacity
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={busy}
      onPress={() => void run(work)}
      style={[styles.link, busy && styles.disabled]}
    >
      <Text style={quiet ? styles.quiet : styles.text}>{label}</Text>
    </TouchableOpacity>
  );
  return (
    <View testID="finalize-qa-setup-link">
      <View style={styles.row}>
        {link(QA_SETUP_LINK_TEXT.start, start)}
        {link(QA_SETUP_LINK_TEXT.hide, hide, true)}
      </View>
      {error ? (
        <Text style={styles.error} accessibilityRole="alert">
          {error}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', columnGap: 16 },
  link: { paddingVertical: 8 },
  text: { fontSize: 12, color: colors.blue400 },
  quiet: { fontSize: 12, color: colors.gray500 },
  disabled: { opacity: 0.4 },
  error: { fontSize: 12, color: colors.red400, textAlign: 'center' },
});

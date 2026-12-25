import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  AppState,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import {
  ENVIRONMENT_SWEEP_EMPTY,
  ENVIRONMENT_SWEEP_INTRO,
  ENVIRONMENT_SWEEP_TITLE,
  RUNNING_ENVIRONMENTS_EMPTY,
  RUNNING_ENVIRONMENTS_INTRO,
  RUNNING_ENVIRONMENTS_POLL_MS,
  RUNNING_ENVIRONMENTS_TITLE,
  environmentSweepView,
  qaSlotsLabel,
  runningEnvironmentView,
  stopAllQaConfirm,
  stopEnvironmentConfirm,
  stoppableQaCount,
  sweepCountLabel,
  type EnvironmentTone,
  type RunningEnvironmentWire,
  type RunningEnvironmentsWire,
} from '../../../../shared/utils/runningEnvironments';
import { useApp } from '../../context/AppContext';
import { colors } from '../../theme/colors';
import { api } from '../../utils/api';

const TONE_COLOR: Record<EnvironmentTone, string> = {
  ok: colors.emerald400,
  busy: colors.sky300,
  error: colors.red400,
  idle: colors.gray400,
};

/**
 * Settings, Hub admin: every QA and PR environment that exists, with Stop, and
 * what the leftover sweep removed lately. Same content as the web section.
 */
export default function RunningEnvironmentsSection({ navigation }: { navigation?: any }) {
  const { setActiveAgentId, setActiveSessionId } = useApp();
  const [data, setData] = useState<RunningEnvironmentsWire | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Only the answer to the newest request is shown.
  const latest = useRef(0);

  const load = useCallback(async () => {
    const seq = ++latest.current;
    try {
      const next = await api.getRunningEnvironments();
      if (seq !== latest.current) return;
      setData(next);
      setError(null);
    } catch (err: any) {
      if (seq === latest.current) setError(err?.message || 'Failed to load the environments');
    }
  }, []);

  useEffect(() => {
    void load();
    // Settings stays mounted behind other screens, so look only while it shows.
    const refresh = () => {
      if (AppState.currentState !== 'active' || navigation?.isFocused?.() === false) return;
      void load();
    };
    const timer = setInterval(refresh, RUNNING_ENVIRONMENTS_POLL_MS);
    const appState = AppState.addEventListener('change', refresh);
    const focus = navigation?.addListener?.('focus', refresh);
    return () => {
      latest.current = -1;
      clearInterval(timer);
      appState.remove();
      focus?.();
    };
  }, [load, navigation]);

  const ask = (
    question: { title: string; message: string; action: string },
    run: () => Promise<unknown>,
  ) => {
    const stop = async () => {
      setBusy(true);
      let failed: string | null = null;
      try {
        await run();
      } catch (err: any) {
        failed = err?.message || 'Failed to stop the environment';
      }
      setBusy(false);
      await load();
      if (failed) setError(failed);
    };
    Alert.alert(question.title, question.message, [
      { text: 'Cancel', style: 'cancel' },
      { text: question.action, style: 'destructive', onPress: () => void stop() },
    ]);
  };

  /** Opens the Finalize run's session or the pull request; null when there is nothing to open. */
  const openerOf = (env: RunningEnvironmentWire): (() => void) | null => {
    const { session, project, prNumber } = env;
    if (session) {
      return () => {
        setActiveAgentId(session.agentId);
        setActiveSessionId(session.id);
        navigation?.navigate('Chat');
      };
    }
    if (prNumber !== null && project.state === 'known') {
      return () => navigation?.navigate('PullRequests', { projectId: project.id, prNumber });
    }
    return null;
  };

  const environments = data?.environments ?? [];
  const qaCount = stoppableQaCount(environments);

  return (
    <View style={styles.container}>
      <Text style={styles.title}>{RUNNING_ENVIRONMENTS_TITLE}</Text>
      <Text style={styles.hint}>{RUNNING_ENVIRONMENTS_INTRO}</Text>
      {data ? (
        <Text style={styles.meta}>{`${data.organization} · ${qaSlotsLabel(data.qaSlots)}`}</Text>
      ) : null}
      {qaCount > 0 ? (
        <TouchableOpacity
          style={[styles.button, styles.dangerButton]}
          disabled={busy}
          onPress={() => ask(stopAllQaConfirm(qaCount), () => api.stopAllQaEnvironments())}
          testID="stop-all-qa"
        >
          <Text style={styles.dangerText}>Stop all QA environments</Text>
        </TouchableOpacity>
      ) : null}
      {error ? <Text style={styles.error}>{error}</Text> : null}
      {!data && !error ? <ActivityIndicator color={colors.gray400} /> : null}
      {data && environments.length === 0 ? (
        <Text style={styles.empty}>{RUNNING_ENVIRONMENTS_EMPTY}</Text>
      ) : null}
      {data
        ? environments.map((env) => {
            const view = runningEnvironmentView(env, data.now);
            const open = openerOf(env);
            return (
              <View key={view.key} style={styles.card} testID={`environment-${env.id}`}>
                <Text style={styles.name}>{`${view.kindLabel} · ${view.project}`}</Text>
                {view.source || env.commit ? (
                  <Text
                    style={open ? styles.link : styles.meta}
                    onPress={open ?? undefined}
                    accessibilityRole={open ? 'link' : undefined}
                    testID={`environment-open-${env.id}`}
                  >
                    {[view.source, env.commit].filter(Boolean).join(' · ')}
                  </Text>
                ) : null}
                <Text style={[styles.state, { color: TONE_COLOR[view.tone] }]}>{view.state}</Text>
                {view.note ? <Text style={styles.note}>{view.note}</Text> : null}
                <Text style={styles.meta}>{`${view.age} · ${view.limit}`}</Text>
                <Text style={styles.meta}>{view.where}</Text>
                {env.canStop ? (
                  <TouchableOpacity
                    style={styles.button}
                    disabled={busy}
                    onPress={() =>
                      ask(stopEnvironmentConfirm(env), () =>
                        api.stopRunningEnvironment(env.kind, env.id),
                      )
                    }
                    testID={`environment-stop-${env.id}`}
                  >
                    <Text style={styles.buttonText}>{view.stopLabel}</Text>
                  </TouchableOpacity>
                ) : null}
              </View>
            );
          })
        : null}

      {data ? (
        <View style={styles.sweep}>
          <Text style={styles.title}>{ENVIRONMENT_SWEEP_TITLE}</Text>
          <Text style={styles.hint}>{ENVIRONMENT_SWEEP_INTRO}</Text>
          <Text style={styles.name}>{sweepCountLabel(data.sweep)}</Text>
          {data.sweep.entries.length === 0 ? (
            <Text style={styles.empty}>{ENVIRONMENT_SWEEP_EMPTY}</Text>
          ) : null}
          {data.sweep.entries.map((entry, i) => {
            const view = environmentSweepView(entry, data.now);
            return (
              <View key={`${entry.at}-${i}`} style={styles.card}>
                <Text style={[styles.state, { color: TONE_COLOR[view.tone] }]}>{view.outcome}</Text>
                <Text style={styles.name}>{view.what}</Text>
                <Text style={styles.meta}>{view.reason}</Text>
                {view.error ? <Text style={styles.error}>{view.error}</Text> : null}
                <Text style={styles.meta}>{view.when}</Text>
              </View>
            );
          })}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { gap: 8 },
  sweep: { gap: 8, marginTop: 16 },
  title: { fontSize: 16, fontWeight: '600', color: colors.white },
  hint: { fontSize: 12, color: colors.gray500 },
  empty: { fontSize: 13, color: colors.gray500, paddingVertical: 12 },
  card: {
    backgroundColor: colors.gray900,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: colors.gray800,
    padding: 10,
    gap: 4,
  },
  name: { fontSize: 13, fontWeight: '600', color: colors.gray200 },
  link: { fontSize: 13, color: colors.blue400 },
  state: { fontSize: 12, fontWeight: '600' },
  note: { fontSize: 12, color: colors.gray400 },
  meta: { fontSize: 11, color: colors.gray500 },
  error: { fontSize: 12, color: colors.red400 },
  button: {
    alignSelf: 'flex-start',
    borderRadius: 8,
    borderWidth: 1,
    borderColor: colors.gray700,
    paddingHorizontal: 12,
    paddingVertical: 8,
    marginTop: 4,
  },
  buttonText: { fontSize: 12, color: colors.gray200 },
  dangerButton: { borderColor: colors.red600 },
  dangerText: { fontSize: 12, color: colors.red400 },
});

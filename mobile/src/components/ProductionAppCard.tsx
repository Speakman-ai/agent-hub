import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  AppState,
  Linking,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import {
  PRODUCTION_EMPTY,
  PRODUCTION_INTRO,
  PRODUCTION_NOT_PUBLIC,
  PRODUCTION_POLL_MS,
  PRODUCTION_TITLE,
  STOP_PRODUCTION_CONFIRM,
  ephemeralDataNote,
  productionActions,
  productionStateView,
  skippedStepsNote,
  type ProductionEnvironmentResponse,
  type ProductionTone,
} from '../../../shared/utils/productionEnvironment';
import { colors } from '../theme/colors';
import { api } from '../utils/api';
import ProductionDeployList from './ProductionDeployList';

const TONE_COLOR: Record<ProductionTone, string> = {
  ok: colors.emerald400,
  busy: colors.sky300,
  error: colors.red400,
  idle: colors.gray400,
};

/** The live app of a self-running project, as on the web Deployments page. */
export default function ProductionAppCard({
  projectId,
  canManage,
  navigation,
}: {
  projectId: string;
  canManage: boolean;
  navigation?: any;
}) {
  const [data, setData] = useState<ProductionEnvironmentResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [logs, setLogs] = useState<string | null>(null);
  // Only the answer to the newest request is shown.
  const latest = useRef(0);

  const show = useCallback(async (request: () => Promise<ProductionEnvironmentResponse>) => {
    const seq = ++latest.current;
    try {
      const next = await request();
      if (seq !== latest.current) return;
      setData(next);
      setError(null);
    } catch (err: any) {
      if (seq === latest.current) setError(err?.message || 'Failed to load the production app');
    }
  }, []);

  useEffect(() => {
    const requests = latest;
    const load = () => show(() => api.getProductionApp(projectId));
    setData(null);
    setLogs(null);
    void load();
    const timer = setInterval(() => {
      if (AppState.currentState !== 'active' || navigation?.isFocused?.() === false) return;
      void load();
    }, PRODUCTION_POLL_MS);
    return () => {
      requests.current++;
      clearInterval(timer);
    };
  }, [projectId, show, navigation]);

  const act = async (request: () => Promise<ProductionEnvironmentResponse>) => {
    setBusy(true);
    setLogs(null);
    await show(request);
    setBusy(false);
  };

  const askToStop = () =>
    Alert.alert(STOP_PRODUCTION_CONFIRM.title, STOP_PRODUCTION_CONFIRM.message, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: STOP_PRODUCTION_CONFIRM.action,
        style: 'destructive',
        onPress: () => void act(() => api.stopProductionApp(projectId)),
      },
    ]);

  const loadLogs = async () => {
    try {
      setLogs((await api.getProductionAppLogs(projectId)).logs || 'No output was kept.');
    } catch (err: any) {
      setError(err?.message || 'Failed to load the logs');
    }
  };

  const env = data?.environment ?? null;
  const view = env && productionStateView(env);
  const can = data ? productionActions(data) : null;
  const notes = env
    ? [ephemeralDataNote(env.ephemeralServices), skippedStepsNote(env.skippedSteps)].filter(
        (note) => note !== null,
      )
    : [];
  const button = (label: string, onPress: () => void) => (
    <TouchableOpacity
      style={styles.button}
      disabled={busy}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
    >
      <Text style={styles.buttonText}>{label}</Text>
    </TouchableOpacity>
  );

  return (
    <View style={styles.card} testID="production-app">
      <Text style={styles.title}>{PRODUCTION_TITLE}</Text>
      {view ? (
        <Text
          style={[styles.state, { color: TONE_COLOR[view.tone] }]}
          testID="production-app-state"
        >
          {view.label}
        </Text>
      ) : null}
      <Text style={styles.meta}>{PRODUCTION_INTRO}</Text>
      {error ? <Text style={styles.error}>{error}</Text> : null}
      {!data && !error ? <ActivityIndicator color={colors.gray400} /> : null}
      {data && !env ? <Text style={styles.text}>{PRODUCTION_EMPTY}</Text> : null}
      {env ? (
        <>
          <Text style={styles.meta}>
            {[
              env.commit && `Commit ${env.commit.slice(0, 7)}`,
              `Size ${env.size}`,
              env.liveSince && `Live since ${new Date(env.liveSince).toLocaleString()}`,
              env.restarts > 0 && `Recent restarts: ${env.restarts}`,
            ]
              .filter(Boolean)
              .join(' · ')}
          </Text>
          {env.detail ? <Text style={styles.text}>{env.detail}</Text> : null}
          {notes.map((note) => (
            <Text key={note} style={styles.warning}>
              {note}
            </Text>
          ))}
          {data?.publicUrl ? (
            <Text
              style={styles.link}
              accessibilityRole="link"
              testID="production-app-url"
              onPress={() => void Linking.openURL(data.publicUrl!).catch(() => {})}
            >
              {data.publicUrl}
            </Text>
          ) : env.state === 'live' ? (
            <Text style={styles.meta}>{PRODUCTION_NOT_PUBLIC}</Text>
          ) : null}
        </>
      ) : null}
      {canManage && can ? (
        <View style={styles.actions}>
          {can.startLatest
            ? button(
                'Start latest commit',
                () => void act(() => api.startProductionApp(projectId, 'latest')),
              )
            : null}
          {can.startLast
            ? button(
                'Start last version again',
                () => void act(() => api.startProductionApp(projectId, 'last')),
              )
            : null}
          {can.stop ? button('Stop', askToStop) : null}
          {can.logs && logs === null ? button('Show logs', () => void loadLogs()) : null}
        </View>
      ) : null}
      {logs !== null ? <Text style={styles.logs}>{logs}</Text> : null}
      <ProductionDeployList
        projectId={projectId}
        canManage={canManage}
        canDeploy={env?.state === 'live'}
        navigation={navigation}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.gray900,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: colors.gray800,
    padding: 12,
    marginBottom: 12,
    gap: 6,
  },
  title: { fontSize: 15, fontWeight: '600', color: colors.white },
  state: { fontSize: 13, fontWeight: '600' },
  text: { fontSize: 13, color: colors.gray300 },
  meta: { fontSize: 12, color: colors.gray500 },
  warning: { fontSize: 12, color: colors.amber400 },
  link: { fontSize: 13, color: colors.sky300, textDecorationLine: 'underline' },
  error: { fontSize: 13, color: colors.red400 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  button: {
    borderRadius: 8,
    borderWidth: 1,
    borderColor: colors.gray700,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  buttonText: { fontSize: 13, color: colors.gray200 },
  logs: { fontSize: 11, color: colors.gray300, fontFamily: 'monospace' },
});

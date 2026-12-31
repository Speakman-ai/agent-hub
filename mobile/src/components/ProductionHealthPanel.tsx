import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, ScrollView, StyleSheet, Text, View } from 'react-native';
import {
  PRODUCTION_HEALTH_COPY as COPY,
  PRODUCTION_HEALTH_POLL_MS,
  durationText,
  healthBars,
  uptimeText,
  usageRows,
  type ProductionHealthWire,
} from '@shared/utils/productionHealth';
import { productionStateView } from '@shared/utils/productionEnvironment';
import { useVisibleIntervalRefresh } from '../hooks/useVisibleIntervalRefresh';
import { colors } from '../theme/colors';
import { api } from '../utils/api';

/** Points per bar, so that a day fits a phone: one bar is half an hour. */
const POINTS_PER_BAR = 3;

function Figure({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <View style={styles.figure}>
      <Text style={styles.muted}>{label}</Text>
      <Text style={styles.value}>{value}</Text>
      {note ? <Text style={styles.muted}>{note}</Text> : null}
    </View>
  );
}

/** How the production app of a self-running project has been, as on the web page. */
export default function ProductionHealthPanel({ projectId }: { projectId: string }) {
  const [data, setData] = useState<ProductionHealthWire | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Only the answer to the newest request is shown.
  const latest = useRef(0);

  const load = useCallback(async () => {
    const seq = ++latest.current;
    try {
      const next = await api.getProductionHealth(projectId);
      if (seq !== latest.current) return;
      setData(next);
      setError(null);
    } catch (err: any) {
      if (seq === latest.current) setError(err?.message || COPY.loadFailed);
    }
  }, [projectId]);

  useEffect(() => {
    setData(null);
    void load();
  }, [load]);
  useVisibleIntervalRefresh(load, PRODUCTION_HEALTH_POLL_MS);

  const view = data?.state
    ? productionStateView({ state: data.state, stopping: data.stopping })
    : null;
  const bars = data ? healthBars(data, POINTS_PER_BAR) : [];
  return (
    <ScrollView contentContainerStyle={styles.content} testID="production-health">
      <Text style={styles.muted}>{COPY.intro}</Text>
      {error ? <Text style={styles.error}>{error}</Text> : null}
      {!data && !error ? <ActivityIndicator color={colors.gray400} /> : null}
      {data && !view ? <Text style={styles.text}>{COPY.empty}</Text> : null}
      {data && view ? (
        <>
          <View style={styles.figures}>
            <Figure
              label="State"
              value={view.label}
              note={
                data.liveSince !== null
                  ? `Up for ${durationText(Date.now() - data.liveSince)}`
                  : (data.detail ?? undefined)
              }
            />
            <Figure label="Uptime, 24 hours" value={uptimeText(data.day.uptime)} />
            <Figure label="Uptime, 7 days" value={uptimeText(data.week.uptime)} />
            <Figure
              label="Restarts, 24 hours"
              value={String(data.day.restarts)}
              note={`${data.week.restarts} in 7 days`}
            />
          </View>
          <View style={styles.card}>
            <Text style={styles.heading}>
              {`Use of what is reserved${data.size ? ` (${data.size.name})` : ''}`}
            </Text>
            {data.now ? null : <Text style={styles.warning}>{COPY.waiting}</Text>}
            {usageRows(data).map((row) => (
              <View key={row.key} testID={`production-usage-${row.key}`}>
                <View style={styles.row}>
                  <Text style={styles.muted}>{row.label}</Text>
                  <Text style={styles.text}>{row.text}</Text>
                </View>
                <View style={styles.track}>
                  <View style={[styles.fill, { width: `${row.percent ?? 0}%` }]} />
                </View>
              </View>
            ))}
          </View>
          {bars.length ? (
            <View style={styles.card}>
              <Text style={styles.heading}>{COPY.chart}</Text>
              <Text style={styles.muted}>Red marks time the app was down.</Text>
              {(['cpu', 'memory'] as const).map((key) => (
                <View key={key}>
                  <Text style={styles.muted}>{key === 'cpu' ? 'CPU' : 'Memory'}</Text>
                  <View style={styles.bars}>
                    {bars.map((b) => (
                      <View
                        key={b.at}
                        style={[
                          styles.bar,
                          {
                            height: b.up ? `${Math.max(2, b[key] ?? 0)}%` : '100%',
                            backgroundColor: b.up ? colors.sky400 : colors.red400,
                          },
                        ]}
                      />
                    ))}
                  </View>
                </View>
              ))}
            </View>
          ) : null}
        </>
      ) : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: { padding: 16, paddingBottom: 32, gap: 12 },
  figures: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  figure: {
    flexGrow: 1,
    flexBasis: '45%',
    borderWidth: 1,
    borderColor: colors.gray800,
    borderRadius: 10,
    padding: 12,
  },
  card: {
    borderWidth: 1,
    borderColor: colors.gray800,
    borderRadius: 10,
    padding: 12,
    gap: 8,
  },
  heading: { fontSize: 14, fontWeight: '600', color: colors.white },
  value: { fontSize: 18, fontWeight: '600', color: colors.white, marginTop: 2 },
  text: { fontSize: 13, color: colors.gray200 },
  muted: { fontSize: 12, color: colors.gray400 },
  warning: { fontSize: 12, color: colors.amber400 },
  error: { fontSize: 13, color: colors.red400 },
  row: { flexDirection: 'row', justifyContent: 'space-between' },
  track: { height: 6, borderRadius: 3, backgroundColor: colors.gray800, marginTop: 4 },
  fill: { height: 6, borderRadius: 3, backgroundColor: colors.sky400 },
  bars: { flexDirection: 'row', alignItems: 'flex-end', height: 56, gap: 1, marginTop: 4 },
  bar: { flex: 1, borderRadius: 1 },
});

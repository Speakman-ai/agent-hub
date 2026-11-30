import React, { useEffect, useState } from 'react';
import { View, Text, StyleSheet, ActivityIndicator } from 'react-native';
import { api } from '../utils/api';
import { colors } from '../theme/colors';
import {
  formatRevertRate,
  mergedSourceLabel,
  overallRevertRate,
  REVERT_RATE_UNDERCOUNT_NOTE,
  shortMonth,
  type QualityStatsResponse,
} from '@shared/utils/qualityStats';

function PairedBars({
  labels,
  back,
  front,
  backColor,
  frontColor,
  under,
}: {
  labels: string[];
  back: number[];
  front: number[];
  backColor: string;
  frontColor: string;
  under?: string[];
}) {
  const max = Math.max(1, ...back, ...front);
  return (
    <View>
      <View style={styles.chart}>
        {labels.map((label, i) => (
          <View key={label} style={styles.barSlot}>
            <View
              style={[
                styles.bar,
                { backgroundColor: backColor, height: `${(back[i] / max) * 100}%` },
              ]}
            />
            <View
              style={[
                styles.bar,
                { backgroundColor: frontColor, height: `${(front[i] / max) * 100}%` },
              ]}
            />
          </View>
        ))}
      </View>
      {under ? (
        <View style={styles.axis}>
          {under.map((u, i) => (
            <Text key={labels[i]} style={styles.axisValue} numberOfLines={1}>
              {u}
            </Text>
          ))}
        </View>
      ) : null}
      <View style={styles.axis}>
        {labels.map((label) => (
          <Text key={label} style={styles.axisLabel} numberOfLines={1}>
            {shortMonth(label)}
          </Text>
        ))}
      </View>
    </View>
  );
}

/** Revert rate and corrections turned into checks (same data as the web panel). */
export default function QualityPanel({ projectId }: { projectId: string }) {
  const [data, setData] = useState<QualityStatsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setError(null);
    setData(null);
    api
      .getProjectQualityStats(projectId)
      .then((res) => {
        if (!cancelled) setData(res);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Failed to load quality');
      });
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  const labels = data?.buckets.map((b) => b.label) ?? [];

  return (
    <View style={styles.card}>
      <Text style={styles.title}>Agent quality</Text>
      {error && <Text style={styles.error}>{error}</Text>}
      {!data && !error && <ActivityIndicator color={colors.gray400} style={{ marginTop: 8 }} />}
      {data && (
        <>
          <View style={styles.section}>
            <View style={styles.rowHeader}>
              <Text style={styles.rowTitle}>Revert rate</Text>
              <Text style={styles.rowStat}>
                {formatRevertRate(overallRevertRate(data))} · {data.reverts.total_reverts} /{' '}
                {data.reverts.total_merged_prs} PRs
              </Text>
            </View>
            <PairedBars
              labels={labels}
              back={data.reverts.merged_prs}
              front={data.reverts.reverts}
              backColor={colors.emerald500}
              frontColor={colors.red500}
              under={data.reverts.revert_rate.map(formatRevertRate)}
            />
            <Text style={styles.meta}>Reverts (red) over merged PRs (green).</Text>
            <Text style={styles.meta}>{mergedSourceLabel(data)}.</Text>
            {!data.reverts.history_available && (
              <Text style={styles.warn}>
                No git history found for this project, so reverts cannot be counted.
              </Text>
            )}
            <Text style={styles.meta}>{REVERT_RATE_UNDERCOUNT_NOTE}</Text>
          </View>
          <View style={styles.section}>
            <View style={styles.rowHeader}>
              <Text style={styles.rowTitle}>Corrections turned into checks</Text>
              <Text style={styles.rowStat}>
                {data.corrections.shipped_total} shipped · {data.corrections.started_total} started
              </Text>
            </View>
            <PairedBars
              labels={labels}
              back={data.corrections.started_cumulative}
              front={data.corrections.shipped_cumulative}
              backColor={colors.gray600}
              frontColor={colors.indigo500}
              under={data.corrections.shipped_cumulative.map(String)}
            />
            <Text style={styles.meta}>
              Running total. Shipped checks merged; started (grey) includes attempts that never
              merged.
              {data.corrections.shipped_without_rule_name > 0
                ? ` ${data.corrections.shipped_without_rule_name} shipped without a rule name.`
                : ''}
            </Text>
          </View>
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { backgroundColor: colors.gray800, borderRadius: 12, padding: 12, marginBottom: 12 },
  title: { color: colors.gray300, fontSize: 13 },
  meta: { color: colors.gray400, fontSize: 11, marginTop: 2 },
  warn: { color: colors.amber400, fontSize: 11, marginTop: 2 },
  error: { color: colors.red400, marginTop: 8 },
  section: {
    marginTop: 10,
    paddingTop: 8,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.gray700,
  },
  rowHeader: { flexDirection: 'row', justifyContent: 'space-between', gap: 8, marginBottom: 6 },
  rowTitle: { color: colors.gray200, fontSize: 13, flexShrink: 1 },
  rowStat: { color: colors.gray400, fontSize: 12 },
  chart: { flexDirection: 'row', alignItems: 'flex-end', gap: 3, height: 64 },
  barSlot: {
    flex: 1,
    height: '100%',
    backgroundColor: colors.gray700,
    borderRadius: 2,
    justifyContent: 'flex-end',
  },
  bar: { position: 'absolute', bottom: 0, left: 0, right: 0, borderRadius: 2 },
  axis: { flexDirection: 'row', gap: 3, marginTop: 2 },
  axisLabel: { flex: 1, textAlign: 'center', color: colors.gray500, fontSize: 9 },
  axisValue: { flex: 1, textAlign: 'center', color: colors.gray400, fontSize: 9 },
});

import React, { useEffect, useState } from 'react';
import { View, Text, TouchableOpacity, StyleSheet, ActivityIndicator } from 'react-native';
import { api } from '../utils/api';
import { colors } from '../theme/colors';
import {
  formatMeanFixRounds,
  formatPassRate,
  formatTopCounts,
  isOutcomesLedgerEmpty,
  OUTCOME_GROUP_BY_OPTIONS,
  OUTCOME_RANGE_OPTIONS,
  outcomeGroupLabel,
  type OutcomeGroupBy,
  type OutcomesResponse,
  unattributedToolErrorsNote,
} from '@shared/utils/outcomes';

export function Chips<T extends string>({
  options,
  value,
  onChange,
}: {
  options: Array<{ value: T; label: string }>;
  value: T;
  onChange: (v: T) => void;
}) {
  return (
    <View style={styles.chipRow}>
      {options.map((o) => (
        <TouchableOpacity
          key={o.value}
          onPress={() => onChange(o.value)}
          accessibilityRole="button"
          accessibilityState={{ selected: value === o.value }}
          style={[styles.chip, value === o.value && styles.chipActive]}
        >
          <Text style={[styles.chipText, value === o.value && styles.chipTextActive]}>
            {o.label}
          </Text>
        </TouchableOpacity>
      ))}
    </View>
  );
}

/** Finalize outcome ledger for the Stats screen (same data as the web panel). */
export default function OutcomesPanel({ projectId }: { projectId: string }) {
  const [groupBy, setGroupBy] = useState<OutcomeGroupBy>('agent');
  const [range, setRange] = useState('30d');
  const [data, setData] = useState<OutcomesResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setError(null);
    setData(null);
    api
      .getProjectOutcomes(projectId, { groupBy, range })
      .then((res) => {
        if (!cancelled) setData(res);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Failed to load outcomes');
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, groupBy, range]);

  return (
    <View style={styles.card}>
      <Text style={styles.title}>Outcomes</Text>
      {data && data.totals.runs > 0 && (
        <Text style={styles.meta}>
          {data.totals.runs} Finalize runs · {formatPassRate(data.totals.pass_rate)} passed ·{' '}
          {formatMeanFixRounds(data.totals.mean_fix_rounds)} fix rounds on average
        </Text>
      )}
      <Chips options={OUTCOME_GROUP_BY_OPTIONS} value={groupBy} onChange={setGroupBy} />
      <Chips options={OUTCOME_RANGE_OPTIONS} value={range} onChange={setRange} />

      {error && <Text style={styles.error}>{error}</Text>}
      {!data && !error && <ActivityIndicator color={colors.indigo400} style={{ marginTop: 8 }} />}
      {data && isOutcomesLedgerEmpty(data) && (
        <Text style={styles.meta}>No Finalize runs or tool errors in this range.</Text>
      )}
      {data && unattributedToolErrorsNote(data) && (
        <Text style={styles.meta}>{unattributedToolErrorsNote(data)}</Text>
      )}
      {data?.groups.map((g) => (
        <View key={g.key ?? ''} style={styles.row}>
          <View style={styles.rowHeader}>
            <Text style={styles.rowTitle} numberOfLines={1}>
              {outcomeGroupLabel(g.key, data.group_by)}
            </Text>
            <Text style={styles.rowStat}>
              {g.runs} runs · {formatPassRate(g.pass_rate)} ·{' '}
              {formatMeanFixRounds(g.mean_fix_rounds)} fix
            </Text>
          </View>
          <Text style={styles.meta} numberOfLines={1}>
            Findings: {formatTopCounts(g.top_review_categories)}
          </Text>
          <Text style={styles.meta} numberOfLines={1}>
            Tool errors: {formatTopCounts(g.top_tool_errors)}
          </Text>
        </View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { backgroundColor: colors.gray800, borderRadius: 12, padding: 12, marginBottom: 12 },
  title: { color: colors.gray300, fontSize: 13 },
  meta: { color: colors.gray400, fontSize: 11, marginTop: 2 },
  error: { color: colors.red400, marginTop: 8 },
  chipRow: { flexDirection: 'row', gap: 6, marginTop: 8 },
  chip: {
    paddingVertical: 5,
    paddingHorizontal: 10,
    borderRadius: 8,
    backgroundColor: colors.gray700,
  },
  chipActive: { backgroundColor: colors.indigo600 },
  chipText: { color: colors.gray300, fontSize: 12 },
  chipTextActive: { color: colors.white, fontWeight: '600' },
  row: {
    marginTop: 8,
    paddingTop: 8,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.gray700,
  },
  rowHeader: { flexDirection: 'row', justifyContent: 'space-between', gap: 8 },
  rowTitle: { color: colors.gray200, fontSize: 13, flexShrink: 1 },
  rowStat: { color: colors.gray400, fontSize: 12 },
});

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import {
  QA_RELEASE_SWEEP_STATUS_LABELS,
  formatTokens,
  releaseSweepCountsText,
  releaseSweepFailures,
  releaseSweepHeading,
  releaseSweepSkipText,
  type QaReleaseSweepWire,
} from '@shared/utils/qaReleaseSweep';
import { useApp } from '../context/AppContext';
import { api } from '../utils/api';
import { qaEventMatches } from '../utils/qa';
import { colors } from '../theme/colors';

const STATUS_COLOR: Record<QaReleaseSweepWire['status'], string> = {
  running: colors.blue300,
  finished: colors.gray300,
  cancelled: colors.gray500,
  failed: colors.red400,
};

function SweepRow({
  sweep,
  onOpenPlan,
  onOpenCard,
}: {
  sweep: QaReleaseSweepWire;
  onOpenPlan: (planId: string) => void;
  onOpenCard?: (cardId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const failures = releaseSweepFailures(sweep);
  const hasDetail = failures.length > 0 || sweep.skipped.length > 0;
  return (
    <View style={styles.row} testID={`qa-sweep-${sweep.id}`}>
      <TouchableOpacity
        testID={`qa-sweep-toggle-${sweep.id}`}
        disabled={!hasDetail}
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen((v) => !v)}
      >
        <View style={styles.rowHead}>
          <Text style={styles.heading} numberOfLines={1}>
            {hasDetail ? (open ? '▾ ' : '▸ ') : ''}
            {releaseSweepHeading(sweep)}
          </Text>
          <Text style={[styles.status, { color: STATUS_COLOR[sweep.status] }]}>
            {QA_RELEASE_SWEEP_STATUS_LABELS[sweep.status]}
          </Text>
        </View>
        <Text style={styles.counts} testID={`qa-sweep-counts-${sweep.id}`}>
          {releaseSweepCountsText(sweep)}
        </Text>
      </TouchableOpacity>
      {sweep.error ? <Text style={styles.error}>{sweep.error}</Text> : null}
      {sweep.budgetExhausted ? (
        <Text style={styles.warn}>
          Stopped at the token budget ({formatTokens(sweep.tokensUsed)} of{' '}
          {formatTokens(sweep.tokenBudget)}).
        </Text>
      ) : null}
      {open ? (
        <View style={styles.detail}>
          {failures.length > 0 ? <Text style={styles.sub}>Failed</Text> : null}
          {failures.map((f) => (
            <View key={f.caseId} style={styles.failure}>
              <Text style={styles.failName}>{f.name}</Text>
              {f.actual ? <Text style={styles.counts}>{f.actual}</Text> : null}
              {f.findingCardId && onOpenCard ? (
                <TouchableOpacity onPress={() => onOpenCard(f.findingCardId!)}>
                  <Text style={styles.link}>Card</Text>
                </TouchableOpacity>
              ) : null}
            </View>
          ))}
          {sweep.skipped.length > 0 ? <Text style={styles.sub}>Skipped</Text> : null}
          {sweep.skipped.map((s) => (
            <Text key={`${s.featureId}-${s.reason}`} style={styles.counts}>
              {releaseSweepSkipText(s)}
            </Text>
          ))}
        </View>
      ) : null}
      {sweep.planId ? (
        <TouchableOpacity onPress={() => onOpenPlan(sweep.planId!)}>
          <Text style={styles.link}>Results</Text>
        </TouchableOpacity>
      ) : null}
    </View>
  );
}

/** Release sweeps on the mobile QA screen: the latest sweeps and their summaries. */
export default function QaReleaseSweepPanel({
  projectId,
  onOpenPlan,
  onOpenCard,
}: {
  projectId: string;
  onOpenPlan: (planId: string) => void;
  onOpenCard?: (cardId: string) => void;
}) {
  const { subscribeQaUpdates } = useApp() as {
    subscribeQaUpdates?: (fn: (event: any) => void) => () => void;
  };
  const [sweeps, setSweeps] = useState<QaReleaseSweepWire[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);

  const load = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const data = await api.listQaReleaseSweeps(projectId, 3);
      if (mine !== seq.current) return;
      setSweeps(Array.isArray(data?.sweeps) ? data.sweeps : []);
      setError(null);
    } catch (e: any) {
      if (mine !== seq.current) return;
      setError(e?.message || 'Failed to load release sweeps');
    }
  }, [projectId]);

  useEffect(() => {
    setSweeps(null);
    void load();
    return () => {
      seq.current += 1;
    };
  }, [load]);

  useEffect(
    () =>
      subscribeQaUpdates?.((event: any) => {
        if (qaEventMatches(event, projectId)) void load();
      }),
    [subscribeQaUpdates, load, projectId],
  );

  return (
    <View style={styles.panel} testID="qa-release-sweeps">
      <Text style={styles.title}>Release sweeps</Text>
      {error ? (
        <Text style={styles.error}>{error}</Text>
      ) : sweeps === null ? (
        <Text style={styles.counts}>Loading…</Text>
      ) : sweeps.length === 0 ? (
        <Text style={styles.counts} testID="qa-release-sweeps-empty">
          No release sweeps yet. Turn them on per deploy environment in Settings.
        </Text>
      ) : (
        sweeps.map((s) => (
          <SweepRow key={s.id} sweep={s} onOpenPlan={onOpenPlan} onOpenCard={onOpenCard} />
        ))
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  panel: {
    marginHorizontal: 12,
    marginTop: 8,
    borderWidth: 1,
    borderColor: colors.gray800,
    borderRadius: 8,
    padding: 10,
    gap: 6,
  },
  title: { fontSize: 13, color: colors.gray300 },
  row: { borderTopWidth: 1, borderTopColor: colors.gray800, paddingTop: 6, gap: 3 },
  rowHead: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  heading: { flex: 1, fontSize: 14, color: colors.gray100 },
  status: { fontSize: 12 },
  counts: { fontSize: 12, color: colors.gray400 },
  sub: { fontSize: 12, color: colors.gray500, marginTop: 4 },
  detail: { paddingLeft: 12, gap: 2 },
  failure: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, alignItems: 'baseline' },
  failName: { fontSize: 12, color: colors.red400 },
  link: { fontSize: 12, color: colors.blue300 },
  warn: { fontSize: 12, color: colors.amber400 },
  error: { fontSize: 12, color: colors.red400 },
});

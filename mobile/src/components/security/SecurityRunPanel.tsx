import React, { useState } from 'react';
import { Switch, Text, TouchableOpacity, View, StyleSheet } from 'react-native';
import {
  categoryRunState,
  notEvaluatedLabel,
  runStatusText,
  runSummaryLabel,
  securityCategories,
  tabLabel,
  type CategoryRunState,
  type SecurityCategory,
} from '@shared/utils/securityScanner';
import { colors } from '../../theme/colors';
import { relativeTime, RUN_STATUS_META } from '../../utils/securityScannerUi';

function StatusGlyph({ state }: { state: CategoryRunState }) {
  const meta = RUN_STATUS_META[state.status];
  return <Text style={[styles.glyph, { color: meta.color }]}>{meta.glyph}</Text>;
}

function NotEvaluated({ items }: { items: CategoryRunState['notEvaluated'] }) {
  const [open, setOpen] = useState(false);
  if (items.length === 0) return null;
  return (
    <View testID="security-not-evaluated">
      <TouchableOpacity
        testID="security-not-evaluated-toggle"
        onPress={() => setOpen((v) => !v)}
        accessibilityState={{ expanded: open }}
      >
        <Text style={styles.notEvaluated}>
          {open ? '▾' : '▸'} {notEvaluatedLabel(items.length)}
        </Text>
      </TouchableOpacity>
      {open
        ? items.map((n, i) => (
            <Text key={`${n.ruleId}-${i}`} style={styles.notEvaluatedItem}>
              <Text style={styles.mono}>{n.ruleId}</Text>: {n.reason}
            </Text>
          ))
        : null}
    </View>
  );
}

/**
 * Run state of one category: last run, status, tool version, failures,
 * checks that were not evaluated, and whether automatic scans include it.
 */
export function CategoryRunHeader({
  runs,
  category,
  canToggle,
  savingToggle,
  onToggleEnabled,
}: {
  runs: any;
  category: SecurityCategory;
  canToggle: boolean;
  savingToggle: boolean;
  onToggleEnabled: (category: SecurityCategory, enabled: boolean) => void;
}) {
  const state = categoryRunState(runs, category);
  return (
    <View style={styles.panel} testID={`security-run-${category}`}>
      <View style={styles.line}>
        <StatusGlyph state={state} />
        <Text style={styles.status} testID="security-run-status">
          {runStatusText(state)}
        </Text>
      </View>
      {state.lastRunAt || state.toolVersions.length > 0 ? (
        <View style={styles.line}>
          {state.lastRunAt ? (
            <Text style={styles.meta} testID="security-run-last">
              Last run {relativeTime(state.lastRunAt)}
            </Text>
          ) : null}
          {state.toolVersions.length > 0 ? (
            <Text style={[styles.meta, styles.mono]} testID="security-run-tool">
              {state.toolVersions.join(', ')}
            </Text>
          ) : null}
        </View>
      ) : null}
      {state.status === 'unavailable' && state.unavailableReason ? (
        <Text style={styles.meta} testID="security-run-unavailable">
          {state.unavailableReason}. Findings already recorded stay as they are.
        </Text>
      ) : null}
      {state.status !== 'unavailable' && state.missingEngines.length > 0 ? (
        <Text style={styles.meta} testID="security-run-missing-engines">
          {state.missingEngines.join('; ')}. Files only those scanners check were not scanned.
        </Text>
      ) : null}
      {state.status === 'partial' || (state.status === 'failed' && state.errors.length > 1)
        ? state.errors.map((e, i) => (
            <Text key={i} style={styles.error} testID="security-run-error">
              {e}
            </Text>
          ))
        : null}
      <NotEvaluated items={state.notEvaluated} />
      {canToggle ? (
        <View style={styles.toggleRow}>
          <Text style={styles.meta}>Include in automatic scans</Text>
          <Switch
            testID={`security-category-enabled-${category}`}
            value={state.enabled}
            disabled={savingToggle}
            onValueChange={(v) => onToggleEnabled(category, v)}
            trackColor={{ false: colors.gray700, true: colors.emerald600 }}
          />
        </View>
      ) : null}
    </View>
  );
}

/** All chip: one line per category so a failed or missing scanner is visible at a glance. */
export function AllCategoriesRunSummary({
  runs,
  onSelect,
}: {
  runs: any;
  onSelect: (category: SecurityCategory) => void;
}) {
  return (
    <View style={[styles.panel, styles.summary]} testID="security-run-summary">
      {securityCategories(runs).map((c) => {
        const state = categoryRunState(runs, c);
        return (
          <TouchableOpacity
            key={c}
            testID={`security-run-summary-${c}`}
            onPress={() => onSelect(c)}
            style={styles.summaryItem}
          >
            <StatusGlyph state={state} />
            <Text style={styles.summaryLabel}>{tabLabel(c)}</Text>
            <Text style={[styles.meta, !state.enabled && styles.off]}>
              {runSummaryLabel(state, relativeTime)}
              {state.enabled ? '' : ' (off)'}
            </Text>
          </TouchableOpacity>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  panel: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderBottomWidth: 1,
    borderBottomColor: colors.gray800,
    gap: 4,
  },
  line: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 8 },
  glyph: { fontSize: 12, fontWeight: '700', width: 12, textAlign: 'center' },
  status: { fontSize: 12, color: colors.gray300, flexShrink: 1 },
  meta: { fontSize: 11, color: colors.gray500 },
  mono: { fontFamily: 'monospace' },
  error: { fontSize: 11, color: colors.red400 },
  notEvaluated: { fontSize: 11, color: colors.amber400 },
  notEvaluatedItem: { fontSize: 11, color: colors.gray400, marginLeft: 12 },
  toggleRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  summary: { flexDirection: 'row', flexWrap: 'wrap', columnGap: 14, rowGap: 6 },
  summaryItem: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  summaryLabel: { fontSize: 11, color: colors.gray300 },
  off: { color: colors.gray600 },
});

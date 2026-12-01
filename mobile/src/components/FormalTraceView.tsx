/**
 * A failed formal-verify check on mobile: the broken rule in words, then the
 * counterexample's numbered steps with only the variables that changed. Ports
 * the web `finalize/FormalTraceView`.
 */
import React, { useState } from 'react';
import { View, Text, TouchableOpacity, StyleSheet, Platform } from 'react-native';
import {
  FORMAL_STATE_HEADLINE,
  collapseFormalValue,
  formatFormalChange,
  type FormalTraceChange,
  type FormalTraceFailure,
  type FormalTraceView as FormalTraceViewData,
} from '@shared/utils/formalTrace';
import { colors } from '../theme/colors';

const MONO = Platform.select({ ios: 'Menlo', default: 'monospace' });

function ChangeLine({ change }: { change: FormalTraceChange }) {
  const [expanded, setExpanded] = useState(false);
  const full = formatFormalChange(change);
  const { text, collapsed } = collapseFormalValue(full);
  return (
    <View style={styles.changeRow} testID="formal-trace-change">
      <Text style={styles.change}>{expanded || !collapsed ? full : text}</Text>
      {collapsed ? (
        <TouchableOpacity onPress={() => setExpanded((v) => !v)} accessibilityRole="button">
          <Text style={styles.link}>{expanded ? 'Show less' : 'Show more'}</Text>
        </TouchableOpacity>
      ) : null}
    </View>
  );
}

function Failure({ failure }: { failure: FormalTraceFailure }) {
  const tone = failure.state === 'violation' ? colors.red400 : colors.amber400;
  return (
    <View style={styles.failure} testID={`formal-trace-failure-${failure.state}`}>
      <Text style={[styles.headline, { color: tone }]}>
        {FORMAL_STATE_HEADLINE[failure.state]}
        {failure.rule ? ` · ${failure.rule}` : ''}
      </Text>
      <Text style={styles.rule}>{failure.ruleText}</Text>
      <Text style={styles.config}>
        {failure.model}/{failure.config}
      </Text>
      {failure.steps.map((s) => (
        <View key={s.step} style={styles.step}>
          <Text style={styles.stepTitle}>
            Step {s.step} · {s.action}
          </Text>
          {s.changes.length === 0 ? (
            <Text style={styles.muted}>No variables changed</Text>
          ) : (
            s.changes.map((c) => <ChangeLine key={c.name} change={c} />)
          )}
        </View>
      ))}
      {failure.ending ? <Text style={styles.change}>{failure.ending}</Text> : null}
      {failure.notes.length > 0 ? (
        <Text style={styles.notes} numberOfLines={12}>
          {failure.notes.join('\n')}
        </Text>
      ) : null}
    </View>
  );
}

export default function FormalTraceView({
  trace,
  onShowRawLog,
}: {
  trace: FormalTraceViewData;
  onShowRawLog?: () => void;
}) {
  return (
    <View testID="formal-trace-view">
      {trace.failures.map((f) => (
        <Failure key={`${f.model}/${f.config}`} failure={f} />
      ))}
      {trace.problems.map((p) => (
        <Text key={p} style={[styles.muted, { color: colors.amber400 }]}>
          {p}
        </Text>
      ))}
      {onShowRawLog ? (
        <TouchableOpacity onPress={onShowRawLog} accessibilityRole="button">
          <Text style={styles.link}>View raw log</Text>
        </TouchableOpacity>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  failure: {
    borderWidth: 1,
    borderColor: colors.gray800,
    borderRadius: 8,
    padding: 10,
    marginBottom: 8,
    backgroundColor: colors.gray950,
  },
  headline: { fontSize: 11, fontWeight: '700' },
  rule: { fontSize: 13, color: colors.gray100, marginTop: 4 },
  config: { fontSize: 10, color: colors.gray500, fontFamily: MONO, marginTop: 4 },
  step: { marginTop: 8 },
  stepTitle: { fontSize: 11, color: colors.gray200, fontFamily: MONO },
  changeRow: { paddingLeft: 12 },
  change: { fontSize: 11, color: colors.gray400, fontFamily: MONO },
  muted: { fontSize: 11, color: colors.gray500, paddingLeft: 12 },
  notes: { fontSize: 10, color: colors.gray500, fontFamily: MONO, marginTop: 6 },
  link: { fontSize: 11, color: colors.sky400, marginTop: 4 },
});

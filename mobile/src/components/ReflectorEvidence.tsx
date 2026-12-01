import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { colors } from '../theme/colors';

const TRIGGER_TEXT: Record<string, string> = {
  fix_no_progress: 'Finalize fix rounds made no progress',
  repeated_review_finding: 'A review finding came back in a later round',
  qa_finding: 'QA filed a finding against this work',
};

/** Why the reflector proposed a change. All text is untrusted and rendered plain. */
export default function ReflectorEvidence({
  id,
  evidence,
  kind = 'lesson',
}: {
  id: string;
  evidence: any;
  kind?: 'lesson' | 'memory';
}) {
  const injected: string[] = Array.isArray(evidence?.injectedLessonIds)
    ? evidence.injectedLessonIds
    : [];
  const injectedMemory: string[] = Array.isArray(evidence?.injectedMemoryIds)
    ? evidence.injectedMemoryIds
    : [];
  const rounds =
    typeof evidence?.fixRoundCount === 'number'
      ? ` · ${evidence.fixRoundCount} fix round${evidence.fixRoundCount === 1 ? '' : 's'}`
      : '';
  return (
    <View style={styles.box} testID={`reflector-evidence-${id}`}>
      <Text style={styles.trigger}>
        {(TRIGGER_TEXT[evidence?.triggerKind] ?? evidence?.triggerKind) + rounds}
        {injected.length ? ` · lessons in the session: ${injected.join(', ')}` : ''}
        {injectedMemory.length ? ` · memory in the session: ${injectedMemory.join(', ')}` : ''}
      </Text>
      {evidence?.enforceable ? (
        <Text style={styles.enforceable} testID={`reflector-enforceable-${id}`}>
          This looks catchable by a lint rule, type or test. Prefer adding that check and rejecting
          the {kind === 'memory' ? 'memory change' : 'lesson'}.
          {evidence.checkSuggestion ? ` Suggested check: ${evidence.checkSuggestion}` : ''}
        </Text>
      ) : null}
      {evidence?.summary ? <Text style={styles.summary}>{evidence.summary}</Text> : null}
      {evidence?.traceExcerpt ? (
        <View>
          <Text style={styles.label}>
            Based on this part of the session
            {evidence.traceExcerptFound === false ? ' (not found in the trace it was shown)' : ''}:
          </Text>
          <Text style={styles.excerpt}>{evidence.traceExcerpt}</Text>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  box: {
    marginTop: 8,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: colors.purple900_40,
    padding: 8,
    gap: 4,
  },
  trigger: { fontSize: 11, color: colors.purple400 },
  enforceable: { fontSize: 12, color: colors.amber400 },
  summary: { fontSize: 12, color: colors.gray400 },
  label: { fontSize: 11, color: colors.gray500 },
  excerpt: {
    fontSize: 12,
    color: colors.gray300,
    fontFamily: 'monospace',
    backgroundColor: colors.gray900,
    padding: 6,
    borderRadius: 4,
  },
});

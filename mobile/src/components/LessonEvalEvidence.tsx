import React, { useEffect, useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import {
  LESSON_EVAL_NOISE_NOTE,
  NO_EVALS_TEXT,
  lessonEvalView,
  verdictText,
} from '@shared/utils/lessonEvalEvidence';
import { api } from '../utils/api';
import { colors } from '../theme/colors';

/**
 * Eval evidence for one pending lesson, shown beside Approve (web parity:
 * client LessonEvalEvidence). Evidence only: nothing here approves or
 * rejects, and no state disables Approve. Eval ids and errors are plain text.
 */
export default function LessonEvalEvidence({
  projectId,
  imp,
  canReview,
  onAddEvals,
  onChanged,
}: {
  projectId: string;
  imp: any;
  canReview: boolean;
  onAddEvals?: () => void;
  onChanged?: () => void;
}) {
  const evidence = imp?.evidence?.evals ?? null;
  const [mergeInto, setMergeInto] = useState<string | null>(evidence?.mergeIntoLessonId ?? null);
  const [requested, setRequested] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const computedAt = evidence?.computedAt ?? null;
  const serverRunning = Boolean(imp?.evalStatus?.running);
  const lastRunEndedAt = imp?.evalStatus?.lastRunEndedAt ?? null;
  useEffect(() => {
    setRequested(false);
  }, [computedAt, serverRunning, lastRunEndedAt]);

  const view = lessonEvalView(imp, mergeInto, requested);
  const similar: any[] = Array.isArray(imp?.similarLessons) ? imp.similarLessons : [];

  const run = async () => {
    if (view.kind === 'running') return;
    setError(null);
    setRequested(true);
    try {
      const res: any = await api.runSkillImprovementEvals(
        projectId,
        imp.skillId,
        imp.id,
        mergeInto,
      );
      if (res?.status !== 'running') {
        setRequested(false);
        onChanged?.();
      }
    } catch (err: any) {
      setRequested(false);
      setError(err?.message || String(err));
    }
  };

  const runLabel = view.kind === 'none' ? 'Run evals' : 'Re-run evals';
  const choices: Array<{ id: string | null; label: string }> = [
    { id: null, label: 'as a new lesson' },
    ...similar.map((s) => ({ id: s.lessonId as string, label: `merged into ${s.lessonId}` })),
  ];

  return (
    <View style={styles.box} testID={`lesson-eval-evidence-${imp.id}`}>
      <Text style={styles.title}>Eval evidence</Text>
      {similar.length && view.kind !== 'no_evals' ? (
        <View style={styles.choiceRow}>
          <Text style={styles.muted}>Compare</Text>
          {choices.map((c) => (
            <TouchableOpacity
              key={c.id ?? 'new'}
              onPress={() => setMergeInto(c.id)}
              style={[styles.chip, mergeInto === c.id ? styles.chipOn : null]}
              testID={`lesson-eval-merge-${imp.id}-${c.id ?? 'new'}`}
            >
              <Text style={styles.chipText}>{c.label}</Text>
            </TouchableOpacity>
          ))}
        </View>
      ) : null}

      {view.kind === 'no_evals' ? (
        <View testID={`lesson-eval-none-${imp.id}`}>
          <Text style={styles.muted}>{NO_EVALS_TEXT}</Text>
          {onAddEvals ? (
            <TouchableOpacity onPress={onAddEvals} hitSlop={8}>
              <Text style={styles.link}>Add evals with Skill Builder</Text>
            </TouchableOpacity>
          ) : null}
        </View>
      ) : null}
      {view.kind === 'none' ? (
        <Text style={styles.muted}>
          Runs this skill&apos;s evals with and without the lesson. Approval does not wait for it.
        </Text>
      ) : null}
      {view.kind === 'running' ? (
        <Text style={styles.muted}>
          Running the evals with and without this lesson. This can take a few minutes.
        </Text>
      ) : null}
      {view.kind === 'stale' ? (
        <Text style={styles.stale} testID={`lesson-eval-stale-${imp.id}`}>
          {view.text}
        </Text>
      ) : null}
      {view.kind === 'failed' ? (
        <Text style={styles.failed} testID={`lesson-eval-failed-${imp.id}`}>
          Could not run the evals: {view.error}
        </Text>
      ) : null}
      {view.kind === 'complete' ? (
        <View testID={`lesson-eval-result-${imp.id}`} style={styles.result}>
          {view.regressions.length ? (
            <View style={styles.regressions} testID={`lesson-eval-regressions-${imp.id}`}>
              <Text style={styles.regressionTitle}>Passed without the lesson, failed with it:</Text>
              <Text style={styles.regressionIds}>{view.regressions.join(', ')}</Text>
            </View>
          ) : null}
          <Text style={styles.counts}>{view.countsText}</Text>
          {view.newlyPassing.length ? (
            <Text style={styles.muted}>
              Failed without, passed with: {view.newlyPassing.join(', ')}
            </Text>
          ) : null}
          {view.notRun.length ? (
            <Text style={styles.stale} testID={`lesson-eval-notrun-${imp.id}`}>
              Did not run (the call failed), not counted: {view.notRun.join(', ')}
            </Text>
          ) : null}
          {view.cases.map((c) => (
            <Text key={c.evalId} style={c.regression ? styles.caseBad : styles.caseLine}>
              {c.evalId}: {verdictText(c.without)} without, {verdictText(c.with)} with
            </Text>
          ))}
          <Text style={styles.note}>{LESSON_EVAL_NOISE_NOTE}</Text>
        </View>
      ) : null}

      {canReview && view.kind !== 'no_evals' ? (
        <TouchableOpacity
          style={styles.button}
          disabled={view.kind === 'running'}
          onPress={run}
          testID={`lesson-eval-run-${imp.id}`}
        >
          <Text style={styles.buttonText}>{view.kind === 'running' ? 'Running…' : runLabel}</Text>
        </TouchableOpacity>
      ) : null}
      {error ? <Text style={styles.failed}>{error}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  box: {
    marginTop: 8,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: colors.gray800,
    padding: 8,
    gap: 4,
  },
  title: { fontSize: 11, fontWeight: '600', color: colors.gray300 },
  choiceRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 4 },
  chip: {
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 4,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  chipOn: { borderColor: colors.indigo500 },
  chipText: { fontSize: 11, color: colors.gray300 },
  muted: { fontSize: 12, color: colors.gray400 },
  link: { fontSize: 12, color: colors.indigo500, marginTop: 2 },
  stale: { fontSize: 12, color: colors.amber400 },
  failed: { fontSize: 12, color: colors.red400 },
  result: { gap: 3 },
  regressions: {
    borderWidth: 1,
    borderColor: colors.red600,
    backgroundColor: colors.red900_50,
    borderRadius: 4,
    padding: 6,
  },
  regressionTitle: { fontSize: 12, fontWeight: '600', color: colors.red400 },
  regressionIds: { fontSize: 12, color: colors.gray200, fontFamily: 'monospace' },
  counts: { fontSize: 12, color: colors.gray200 },
  caseLine: { fontSize: 11, color: colors.gray500, fontFamily: 'monospace' },
  caseBad: { fontSize: 11, color: colors.red400, fontFamily: 'monospace' },
  note: { fontSize: 11, color: colors.gray500 },
  button: {
    alignSelf: 'flex-start',
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
    marginTop: 2,
  },
  buttonText: { fontSize: 12, color: colors.gray200 },
});

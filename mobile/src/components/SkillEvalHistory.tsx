import React, { useCallback, useEffect, useRef, useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { api } from '../utils/api';
import { formatDateTime } from '../utils/time';
import { colors } from '../theme/colors';

const PAGE_SIZE = 10;

type CompareOk = { status: 'ok'; data: any };
type CompareFailed = { status: 'error'; error: string };
type CompareEntry = { status: 'loading' } | CompareOk | CompareFailed;

const CHANGE_TEXT: Record<string, string> = {
  newly_passing: 'now passes',
  newly_failing: 'now fails',
  unchanged: 'same result',
  added: 'new case',
  removed: 'case removed',
  ungraded: 'no assertions',
};

const CHANGE_COLOR: Record<string, string> = {
  newly_passing: colors.emerald400,
  newly_failing: colors.red400,
  unchanged: colors.gray400,
  added: colors.sky400,
  removed: colors.gray500,
  ungraded: colors.gray500,
};

function passText(passed: number, graded: number): string {
  return `${passed}/${graded}`;
}

/** One entry per change kind that occurred, always with its count. */
export function describeComparison(cmp: any): string {
  const order = ['newly_passing', 'newly_failing', 'unchanged', 'added', 'removed', 'ungraded'];
  const parts = order
    .filter((k) => (cmp?.counts?.[k] ?? 0) > 0)
    .map((k) => `${cmp.counts[k]} ${CHANGE_TEXT[k]}`);
  return parts.join(' · ') || 'No cases to compare';
}

function Comparison({ data }: { data: any }) {
  if (!data?.comparison) {
    return <Text style={styles.muted}>First stored run for this skill, nothing before it.</Text>;
  }
  const cmp = data.comparison;
  const changed = [
    cmp.skillChanged ? 'The skill text changed between these runs' : null,
    cmp.evalsChanged ? 'the eval cases changed' : null,
  ].filter(Boolean);
  return (
    <View style={styles.compare} testID={`skill-eval-compare-${cmp.currentRunId}`}>
      <Text style={styles.body}>
        {`With skill ${passText(cmp.current.withSkillPassed, cmp.current.graded)} passed, before ${passText(cmp.previous.withSkillPassed, cmp.previous.graded)}. Baseline ${passText(cmp.current.baselinePassed, cmp.current.graded)}, before ${passText(cmp.previous.baselinePassed, cmp.previous.graded)}.`}
      </Text>
      <Text style={styles.secondary}>{describeComparison(cmp)}</Text>
      {changed.length ? (
        <Text style={styles.warn}>{`${changed.join(', and ')}.`}</Text>
      ) : (
        <Text style={styles.muted}>
          Same skill text and eval cases: any difference is model variation.
        </Text>
      )}
      {cmp.cases.map((c: any) => (
        <Text key={c.evalId} style={styles.secondary}>
          <Text style={styles.mono}>{c.evalId}</Text>
          {'  '}
          <Text style={{ color: CHANGE_COLOR[c.change] ?? colors.gray400 }}>
            {CHANGE_TEXT[c.change] ?? c.change}
          </Text>
          {c.definitionChanged ? <Text style={styles.warn}> (case edited)</Text> : null}
        </Text>
      ))}
    </View>
  );
}

/** Stored eval runs for a project skill, with a compare against the previous run. */
export default function SkillEvalHistory({
  projectId,
  skillId,
}: {
  projectId: string;
  skillId: string;
}) {
  const [runs, setRuns] = useState<any[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  // Comparison state lives per run, so one run's late result or failure can
  // never render under another run.
  const [compare, setCompare] = useState<Record<string, CompareEntry>>({});

  // Every async result checks a counter before touching state. `list` is
  // bumped on each list request and on a skill change; `target` only on a
  // skill change, which drops compare responses for the old skill.
  const gens = useRef({ list: 0, target: 0 });

  const load = useCallback(
    async (offset: number) => {
      const gen = ++gens.current.list;
      setLoading(true);
      setError(null);
      try {
        const page = await api.getSkillEvalRuns(projectId, skillId, PAGE_SIZE, offset);
        if (gen !== gens.current.list) return;
        setRuns((prev) => (offset === 0 ? page.runs : [...prev, ...page.runs]));
        setTotal(page.total);
      } catch (err: any) {
        if (gen !== gens.current.list) return;
        setError(err?.message || 'Could not load eval history');
      } finally {
        if (gen === gens.current.list) setLoading(false);
      }
    },
    [projectId, skillId],
  );

  useEffect(() => {
    setRuns([]);
    setTotal(0);
    setOpenId(null);
    setCompare({});
    void load(0);
    const counters = gens.current;
    return () => {
      // Invalidate whatever is still in flight for this target.
      counters.list++;
      counters.target++;
    };
  }, [load]);

  const toggleCompare = async (runId: string) => {
    if (openId === runId) {
      setOpenId(null);
      return;
    }
    setOpenId(runId);
    const existing = compare[runId];
    if (existing && existing.status !== 'error') return;
    const gen = gens.current.target;
    setCompare((prev) => ({ ...prev, [runId]: { status: 'loading' } }));
    let entry: CompareEntry;
    try {
      entry = { status: 'ok', data: await api.compareSkillEvalRun(projectId, skillId, runId) };
    } catch (err: any) {
      entry = { status: 'error', error: err?.message || 'Could not compare runs' };
    }
    if (gen !== gens.current.target) return;
    setCompare((prev) => ({ ...prev, [runId]: entry }));
  };

  return (
    <View style={styles.wrap} testID={`skill-eval-history-${skillId}`}>
      <Text style={styles.title}>Eval history</Text>
      <Text style={styles.muted}>
        Each case is a substring or regex check on a single model reply, so one run is noisy. Read
        the counts, not a single flipped case.
      </Text>
      {error ? <Text style={styles.error}>{error}</Text> : null}
      {!loading && !error && runs.length === 0 ? (
        <Text style={styles.muted}>No eval runs stored yet.</Text>
      ) : null}
      {runs.map((run) => (
        <View key={run.id} style={styles.row} testID={`skill-eval-run-${run.id}`}>
          <Text style={styles.secondary}>
            {`${formatDateTime(run.createdAt)} · with skill ${passText(run.withSkillPassed, run.graded)} · baseline ${passText(run.baselinePassed, run.graded)} · ${run.total} case${run.total === 1 ? '' : 's'} · ${String(run.skillHash).slice(0, 8)}`}
          </Text>
          <TouchableOpacity
            onPress={() => void toggleCompare(run.id)}
            testID={`skill-eval-compare-btn-${run.id}`}
            accessibilityRole="button"
          >
            <Text style={styles.link}>{openId === run.id ? 'Hide' : 'Compare with previous'}</Text>
          </TouchableOpacity>
          {openId === run.id ? (
            compare[run.id]?.status === 'ok' ? (
              <Comparison data={(compare[run.id] as CompareOk).data} />
            ) : compare[run.id]?.status === 'error' ? (
              <Text style={styles.error}>{(compare[run.id] as CompareFailed).error}</Text>
            ) : (
              <Text style={styles.muted}>Loading…</Text>
            )
          ) : null}
        </View>
      ))}
      {loading ? <Text style={styles.muted}>Loading…</Text> : null}
      {!loading && runs.length < total ? (
        <TouchableOpacity onPress={() => void load(runs.length)} accessibilityRole="button">
          <Text style={styles.link}>Show older runs</Text>
        </TouchableOpacity>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    marginTop: 12,
    paddingTop: 10,
    borderTopWidth: 1,
    borderTopColor: colors.gray800,
    gap: 6,
  },
  title: { fontSize: 13, fontWeight: '600', color: colors.gray300 },
  row: {
    borderWidth: 1,
    borderColor: colors.gray800,
    borderRadius: 6,
    padding: 8,
    gap: 4,
  },
  compare: { gap: 3, marginTop: 4 },
  body: { fontSize: 12, color: colors.gray300 },
  secondary: { fontSize: 12, color: colors.gray400 },
  muted: { fontSize: 11, color: colors.gray500 },
  warn: { fontSize: 12, color: colors.amber400 },
  error: { fontSize: 12, color: colors.red400 },
  link: { fontSize: 12, color: colors.indigo300 },
  mono: { fontFamily: 'monospace', color: colors.gray300 },
});

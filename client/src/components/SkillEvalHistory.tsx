import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../utils/api';
import { formatDateTime } from '../utils/time';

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

const CHANGE_CLASS: Record<string, string> = {
  newly_passing: 'text-emerald-300',
  newly_failing: 'text-red-300',
  unchanged: 'text-gray-400',
  added: 'text-sky-300',
  removed: 'text-gray-500',
  ungraded: 'text-gray-500',
};

function passText(passed: number, graded: number): string {
  return `${passed}/${graded}`;
}

/** One line per change kind that occurred, always with its count. */
export function describeComparison(cmp: any): string {
  const order = ['newly_passing', 'newly_failing', 'unchanged', 'added', 'removed', 'ungraded'];
  const parts = order
    .filter((k) => (cmp.counts?.[k] ?? 0) > 0)
    .map((k) => `${cmp.counts[k]} ${CHANGE_TEXT[k]}`);
  return parts.join(' · ') || 'No cases to compare';
}

function Comparison({ data }: { data: any }) {
  if (!data.comparison) {
    return (
      <p className="text-[11px] text-gray-500">
        First stored run for this skill, nothing before it.
      </p>
    );
  }
  const cmp = data.comparison;
  return (
    <div className="space-y-1" data-testid={`skill-eval-compare-${cmp.currentRunId}`}>
      <p className="text-[11px] text-gray-300">
        With skill {passText(cmp.current.withSkillPassed, cmp.current.graded)} passed, before{' '}
        {passText(cmp.previous.withSkillPassed, cmp.previous.graded)}. Baseline{' '}
        {passText(cmp.current.baselinePassed, cmp.current.graded)}, before{' '}
        {passText(cmp.previous.baselinePassed, cmp.previous.graded)}.
      </p>
      <p className="text-[11px] text-gray-400">{describeComparison(cmp)}</p>
      {cmp.skillChanged || cmp.evalsChanged ? (
        <p className="text-[11px] text-amber-300/90">
          {[
            cmp.skillChanged ? 'The skill text changed between these runs' : null,
            cmp.evalsChanged ? 'the eval cases changed' : null,
          ]
            .filter(Boolean)
            .join(', and ')}
          .
        </p>
      ) : (
        <p className="text-[11px] text-gray-500">
          Same skill text and eval cases: any difference is model variation.
        </p>
      )}
      <ul className="space-y-0.5">
        {cmp.cases.map((c: any) => (
          <li key={c.evalId} className="flex items-center gap-2 text-[11px]">
            <code className="text-gray-300">{c.evalId}</code>
            <span className={CHANGE_CLASS[c.change] ?? 'text-gray-400'}>
              {CHANGE_TEXT[c.change] ?? c.change}
            </span>
            {c.definitionChanged ? <span className="text-amber-300/80">(case edited)</span> : null}
          </li>
        ))}
      </ul>
    </div>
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
    <div
      className="mt-4 border-t border-gray-800 pt-3"
      data-testid={`skill-eval-history-${skillId}`}
    >
      <h4 className="text-xs font-semibold text-gray-300">Eval history</h4>
      <p className="mt-0.5 text-[10px] text-gray-500">
        Each case is a substring or regex check on a single model reply, so one run is noisy. Read
        the counts, not a single flipped case.
      </p>
      {error ? <p className="mt-2 text-[11px] text-red-300">{error}</p> : null}
      {!loading && !error && runs.length === 0 ? (
        <p className="mt-2 text-[11px] text-gray-500">No eval runs stored yet.</p>
      ) : null}
      <ul className="mt-2 space-y-1.5">
        {runs.map((run) => (
          <li
            key={run.id}
            className="rounded border border-gray-800 bg-gray-900/40 px-2 py-1.5"
            data-testid={`skill-eval-run-${run.id}`}
          >
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px]">
              <span className="text-gray-400">{formatDateTime(run.createdAt)}</span>
              <span className="text-gray-200">
                with skill {passText(run.withSkillPassed, run.graded)}
              </span>
              <span className="text-gray-400">
                baseline {passText(run.baselinePassed, run.graded)}
              </span>
              <span className="text-gray-500">
                {run.total} case{run.total === 1 ? '' : 's'}
              </span>
              <span className="font-mono text-[10px] text-gray-600" title="Skill content hash">
                {String(run.skillHash).slice(0, 8)}
              </span>
              <button
                type="button"
                onClick={() => void toggleCompare(run.id)}
                className="ml-auto text-[11px] text-indigo-300 hover:text-indigo-200"
                data-testid={`skill-eval-compare-btn-${run.id}`}
              >
                {openId === run.id ? 'Hide' : 'Compare with previous'}
              </button>
            </div>
            {openId === run.id ? (
              <div className="mt-1.5">
                {compare[run.id]?.status === 'ok' ? (
                  <Comparison data={(compare[run.id] as CompareOk).data} />
                ) : compare[run.id]?.status === 'error' ? (
                  <p className="text-[11px] text-red-300">
                    {(compare[run.id] as CompareFailed).error}
                  </p>
                ) : (
                  <p className="text-[11px] text-gray-500">Loading…</p>
                )}
              </div>
            ) : null}
          </li>
        ))}
      </ul>
      {loading ? <p className="mt-2 text-[11px] text-gray-500">Loading…</p> : null}
      {!loading && runs.length < total ? (
        <button
          type="button"
          onClick={() => void load(runs.length)}
          className="mt-2 text-[11px] text-indigo-300 hover:text-indigo-200"
        >
          Show older runs
        </button>
      ) : null}
    </div>
  );
}

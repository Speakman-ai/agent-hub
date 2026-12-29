/**
 * QA run evidence: metadata of a run's screenshots, and the chat summary its
 * session gets when the run ends.
 */
import { randomUUID } from 'crypto';
import { getDb, getStmts } from './db.js';
import { qaRunCaseIds } from './qa-status.js';
import type {
  MessageRow,
  QaCaseRow,
  QaPlanRow,
  QaResultRow,
  QaRunRow,
  QaVerdict,
  RouteDeps,
} from './types.js';

export interface QaScreenshot {
  id: string;
  filename: string;
  contentType: string;
}

/** Artifact metadata by id, for the given run session. Deleted artifacts are absent. */
export function qaScreenshotsBySession(
  sessionId: string | null,
  ids: string[],
): Map<string, QaScreenshot> {
  const unique = [...new Set(ids)];
  if (!sessionId || unique.length === 0) return new Map();
  const rows = getDb()
    .prepare(
      `SELECT id, filename, content_type FROM artifacts
        WHERE session_id = ? AND id IN (${unique.map(() => '?').join(',')})`,
    )
    .all(sessionId, ...unique) as Array<{ id: string; filename: string; content_type: string }>;
  return new Map(
    rows.map((r) => [r.id, { id: r.id, filename: r.filename, contentType: r.content_type }]),
  );
}

export function parseQaArtifactIds(raw: string): string[] {
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

const VERDICT_TEXT: Record<QaVerdict, string> = {
  pass: 'pass',
  fail: 'fail',
  needs_change: 'needs change',
  blocked: 'blocked',
};

/**
 * Markdown summary of a finished run: verdict counts, then one line per
 * in-scope case with its screenshot names. Pure.
 */
export function buildQaRunSummary(args: {
  plan: Pick<QaPlanRow, 'id' | 'title'>;
  run: Pick<QaRunRow, 'id' | 'iteration' | 'status' | 'scope'>;
  /** In-scope cases, in run order. */
  cases: Array<Pick<QaCaseRow, 'id' | 'title'>>;
  results: QaResultRow[];
  screenshots: Map<string, QaScreenshot>;
}): string {
  const { plan, run, cases, results, screenshots } = args;
  const byCase = new Map(results.map((r) => [r.case_id, r]));
  const counts: Record<QaVerdict, number> = { pass: 0, fail: 0, needs_change: 0, blocked: 0 };
  let missing = 0;
  for (const c of cases) {
    const r = byCase.get(c.id);
    if (r) counts[r.verdict] += 1;
    else missing += 1;
  }
  const tally = [
    `${counts.pass} passed`,
    `${counts.fail} failed`,
    counts.needs_change ? `${counts.needs_change} needs change` : null,
    counts.blocked ? `${counts.blocked} blocked` : null,
    missing ? `${missing} without a result` : null,
  ]
    .filter(Boolean)
    .join(', ');

  const lines = cases.map((c, i) => {
    const r = byCase.get(c.id);
    if (!r) return `${i + 1}. **${c.title}**: no result`;
    const parts = [`${i + 1}. **${c.title}**: ${VERDICT_TEXT[r.verdict]}`];
    const shots = parseQaArtifactIds(r.screenshot_artifact_ids)
      .map((id) => screenshots.get(id)?.filename)
      .filter((n): n is string => !!n);
    if (shots.length > 0) parts.push(`screenshots: ${shots.map((n) => `\`${n}\``).join(', ')}`);
    return parts.join(' · ');
  });

  return [
    `**QA run #${run.iteration} ${run.status}** · ${plan.title}`,
    '',
    `${cases.length} case(s)${run.scope === 'failed_only' ? ' (failed only)' : ''}: ${tally}.`,
    '',
    ...lines,
    '',
    `Screenshots are in this session's Artifacts panel. Plan \`${plan.id}\`, run \`${run.id}\`.`,
  ].join('\n');
}

/**
 * Post the run summary into the run's session as a QA-agent message and
 * broadcast it. Does not start a model turn. Best-effort: a failure is logged
 * and never undoes the run transition that triggered it.
 */
export function postQaRunSummary(
  deps: Pick<RouteDeps, 'broadcast' | 'findProject'>,
  runId: string,
): void {
  try {
    const s = getStmts();
    const run = s.getQaRun.get(runId);
    if (!run?.session_id || (run.status !== 'passed' && run.status !== 'failed')) return;
    const session = s.getSession.get(run.session_id) as
      | { id: string; agent_id: string; deleted_at?: string | null }
      | undefined;
    if (!session || session.deleted_at) return;
    const plan = s.getQaPlan.get(run.plan_id);
    const project = plan && deps.findProject(plan.project_id);
    if (!plan || !project) return;
    const scope = new Set(qaRunCaseIds(run));
    const cases = s.listQaCasesByPlan.all(plan.id).filter((c) => scope.has(c.id));
    const results = s.listQaResultsByRun.all(run.id);
    const screenshots = qaScreenshotsBySession(
      run.session_id,
      results.flatMap((r) => parseQaArtifactIds(r.screenshot_artifact_ids)),
    );
    const content = buildQaRunSummary({
      plan,
      run,
      cases,
      results,
      screenshots,
    });
    const agent = project.agents?.find((a) => a.id === session.agent_id);
    const msgId = randomUUID();
    s.addMessage.run(
      msgId,
      session.id,
      'assistant',
      content,
      null,
      null,
      null,
      JSON.stringify({ kind: 'qa_run_summary', planId: plan.id, runId: run.id }),
      session.agent_id,
      agent?.name ?? null,
      agent?.color ?? null,
    );
    const message = s.getMessageById.get(msgId) as MessageRow | undefined;
    if (message) deps.broadcast({ type: 'message_added', sessionId: session.id, message });
  } catch (err) {
    console.warn(
      `[qa] failed to post run summary run=${runId}:`,
      err instanceof Error ? err.message : err,
    );
  }
}

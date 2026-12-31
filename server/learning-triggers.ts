/**
 * Notices that the same mistake keeps happening and has a check proposed for it.
 *
 * One pass over a project reads what happened in the last 30 days, groups it by
 * root cause, and per root cause either adds the new occurrences to the proposal
 * that is open for it, or asks the reflector for a check and records that as a
 * proposal (check-proposals.ts). Nothing is applied: a person decides.
 *
 *   trigger          root cause                              proposed when
 *   qa_failure       the feature of the case, else its title  it failed in 2 Finalize runs
 *   review_category  category and feature (else folder)       raised on 3 cards
 *   chat_correction  the words of the rule (chat-rules.ts)    said twice, or a rule is asked for
 *   escaped_defect   feature of the cause, else its folder    one link that is at least
 *                    or card                                  high confidence or confirmed
 *   tool_error       tool and the words of the summary       agents reported it in 3 sessions
 *
 * After a dismissal the root cause is left alone for 90 days. After that, and
 * after a check for it shipped, only what happened since counts.
 *
 * Passes run in the live Hub only, for projects with the reflector on, on a timer
 * and as soon as an escaped defect is linked. Old chat sentences are deleted by a
 * job of its own (`sweepChatRules`), which depends on none of that.
 */
import { randomUUID } from 'crypto';
import {
  CHAT_RULE_RETENTION_MS,
  isSameRule,
  normalizeRule,
  storeTextFrom,
  type TextSource,
} from './chat-rules.js';
import { runInOrg } from './org-context.js';
import { currentOrg, findOrgProject, orgBroadcast, stayInOrg } from './org-work.js';
import { automaticWorkRefusal } from './project-autonomy.js';
import {
  addProposalEvidence,
  closeAbandonedProposals,
  createCheckProposal,
  MAX_PROPOSAL_EVIDENCE,
  proposalRows,
  type CheckProposalDeps,
  type CheckProposalRow,
} from './check-proposals.js';
import { sweepShippedCorrectionChecks } from './correction-checks.js';
import { getDb, getStmts } from './db.js';
import { featuresForPath, loadFeatureMap, type FeatureMap } from './feature-map.js';
import { FAMILY_SQL } from './finalize/qa-history.js';
import { hubJobMayRun } from './hub-jobs.js';
import { buildRedactionConfig, redactText } from './logs/log-redaction.js';
import {
  reflectOnRootCause,
  reflectorRunsToday,
  resolveReflectorSettings,
  type RootCauseReflection,
} from './reflector.js';
import { getSessionOwner } from './session-ownership.js';
import { onEscapedDefect } from './signals/escaped-defect-events.js';
import { linkRow, listEscapedDefects } from './signals/escaped-defect-store.js';
import type { Project, RouteDeps, SessionRow } from './types.js';
import type {
  CheckProposalEvidence,
  CheckProposalTrigger,
} from '../shared/utils/checkProposals.js';
import { ESCAPED_DEFECT_KIND_LABELS } from '../shared/utils/escapedDefects.js';
import type { FinalizeQaProgress } from '../shared/utils/finalizeQaProgress.js';

const DAY_MS = 24 * 60 * 60 * 1000;

export const LEARNING_TRIGGERS_CRON = '*/20 * * * *';
/** How far back occurrences count: as long as what people wrote is kept. */
export const LEARNING_WINDOW_MS = CHAT_RULE_RETENTION_MS;
export const QA_FAILURE_RUNS = 2;
export const REVIEW_CATEGORY_CARDS = 3;
export const CHAT_CORRECTIONS = 2;
export const TOOL_ERROR_SESSIONS = 3;
/** How long a dismissed root cause is not proposed again. */
export const DISMISSED_QUIET_MS = 90 * DAY_MS;
/**
 * Model runs per project and UTC day for these triggers. They also count toward
 * the project's own limit for the reflector, which can be lower.
 */
export const LEARNING_RUNS_PER_DAY = 3;
/** Least time between two attempts at the same root cause. */
const RETRY_AFTER_MS = DAY_MS;
const MAX_TEXT = 400;

/** Findings about the runner, or that no category fits, have no common cause. */
const NO_CATEGORY = ['environment', 'uncategorized'];

export interface LearningDeps extends Pick<CheckProposalDeps, 'broadcast'> {
  getProjects: RouteDeps['getProjects'];
  now?: () => number;
  mayRun?: () => boolean;
  /** The model run. Replaced by the preview's test data. */
  reflect?: typeof reflectOnRootCause;
}

interface Candidate {
  trigger: CheckProposalTrigger;
  rootCause: string;
  /** What it has in common, in the words of each occurrence, by its ref. */
  labels: Map<string, string>;
  evidence: CheckProposalEvidence[];
  /** Whether these occurrences are enough to propose a check. */
  enough: (evidence: readonly CheckProposalEvidence[]) => boolean;
}

const redaction = buildRedactionConfig();
const tidy = (text: string): string =>
  redactText(text, redaction).value.replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT);

const cardsIn = (evidence: readonly CheckProposalEvidence[]): number =>
  new Set(evidence.map((e) => e.cardId)).size;

class Candidates {
  private readonly byCause = new Map<string, Candidate>();

  constructor(
    private readonly trigger: CheckProposalTrigger,
    private readonly enough: Candidate['enough'],
  ) {}

  add(rootCause: string, label: string, occurrence: CheckProposalEvidence): void {
    const found = this.byCause.get(rootCause);
    if (!found) {
      const { trigger, enough } = this;
      const labels = new Map([[occurrence.ref, label]]);
      this.byCause.set(rootCause, { trigger, rootCause, labels, evidence: [occurrence], enough });
    } else if (!found.labels.has(occurrence.ref)) {
      found.labels.set(occurrence.ref, label);
      found.evidence.push(occurrence);
    }
  }

  all(): Candidate[] {
    return [...this.byCause.values()];
  }
}

// ── What happened ─────────────────────────────────────────────────────────

/** Cards of a run whose row names none, through the session. */
const CARD_OF_RUN = `COALESCE(NULLIF(f.card_id, ''),
  (SELECT k.id FROM kanban_cards k WHERE k.session_id = f.session_id LIMIT 1))`;

function qaFailures(projectId: string, since: number, map: FeatureMap | null): Candidate[] {
  const found = new Candidates('qa_failure', (e) => e.length >= QA_FAILURE_RUNS);
  const rounds = getDb()
    .prepare(
      `SELECT r.run_id, r.recorded_at, r.progress, f.session_id, ${CARD_OF_RUN} AS card_id,
              ${FAMILY_SQL} AS family_id
         FROM finalize_qa_rounds r JOIN finalize_runs f ON f.id = r.run_id
        WHERE r.project_id = ? AND r.recorded_at >= ?
          AND (r.progress LIKE '%"verdict":"fail"%' OR r.progress LIKE '%"verdict":"needs_change"%')
        ORDER BY r.recorded_at`,
    )
    .all(projectId, since) as Array<{
    run_id: string;
    recorded_at: number;
    progress: string;
    session_id: string | null;
    card_id: string | null;
    family_id: string;
  }>;
  const caseFeature = getDb().prepare('SELECT feature_id FROM qa_cases WHERE id = ?').pluck();
  const actual = getDb()
    .prepare('SELECT actual FROM qa_results WHERE run_id = ? AND case_id = ?')
    .pluck();
  for (const round of rounds) {
    const { cases } = JSON.parse(round.progress) as FinalizeQaProgress;
    for (const c of cases) {
      const last = c.attempts.at(-1);
      if (last?.verdict !== 'fail' && last?.verdict !== 'needs_change') continue;
      const featureId = caseFeature.get(c.caseId) as string | null | undefined;
      const title = tidy(c.title);
      const saw = tidy((actual.get(last.qaRunId, c.caseId) as string | undefined) ?? '');
      const feature = map?.features.find((f) => f.id === featureId)?.name ?? featureId;
      found.add(
        featureId ? `feature:${featureId}` : `case:${title.toLowerCase()}`,
        featureId ? `QA cases of the feature ${feature} fail` : `the QA case "${title}" fails`,
        {
          // Fix rounds are one run, and so is a run the Hub started again after an outage.
          ref: `qa:${round.family_id}`,
          at: round.recorded_at,
          text: `QA case "${title}" failed.${saw ? ` ${saw}` : ''}`.slice(0, MAX_TEXT),
          ...{ cardId: round.card_id, runId: round.run_id, sessionId: round.session_id },
        },
      );
    }
  }
  return found.all();
}

/** The feature that owns a file, else the first two folders it is in. */
function areaOf(file: string, map: FeatureMap | null): string {
  const feature = map && featuresForPath(map, file)[0];
  if (feature) return `feature ${feature.id}`;
  const folders = file
    .replace(/^\.?\//, '')
    .split('/')
    .slice(0, -1);
  return folders.slice(0, 2).join('/') || 'the top folder';
}

function reviewFindings(projectId: string, since: number, map: FeatureMap | null): Candidate[] {
  const found = new Candidates('review_category', (e) => cardsIn(e) >= REVIEW_CATEGORY_CARDS);
  // A finding a person already turned into a check, or does not want one for, is settled.
  const findings = getDb()
    .prepare(
      `SELECT x.run_id, x.file_path, x.category, x.body, x.created_at,
              COALESCE(f.session_id, r.session_id) AS session_id,
              COALESCE(NULLIF(r.card_id, ''), ${CARD_OF_RUN}) AS card_id
         FROM finalize_review_findings x
         LEFT JOIN finalize_review_rounds r ON r.id = x.round_id
         LEFT JOIN finalize_runs f ON f.id = x.run_id
        WHERE x.project_id = @projectId AND x.created_at >= @since
          AND x.category NOT IN (${NO_CATEGORY.map((c) => `'${c}'`).join(', ')})
          AND NOT EXISTS (SELECT 1 FROM correction_checks c
                           WHERE c.project_id = @projectId AND c.finding_key = x.fingerprint)
          AND NOT EXISTS (SELECT 1 FROM finding_check_suggestion_dismissals d
                           WHERE d.project_id = @projectId AND d.finding_key = x.fingerprint)
        ORDER BY x.created_at`,
    )
    .all({ projectId, since }) as Array<{
    run_id: string;
    file_path: string;
    category: string;
    body: string;
    created_at: number;
    session_id: string | null;
    card_id: string | null;
  }>;
  for (const f of findings) {
    if (!f.card_id) continue;
    const area = areaOf(f.file_path, map);
    found.add(`${f.category}|${area}`, `${f.category} findings in ${area}`, {
      ref: `finding:${f.run_id}`,
      at: f.created_at,
      text: tidy(`${f.file_path}: ${f.body}`),
      ...{ cardId: f.card_id, runId: f.run_id, sessionId: f.session_id },
    });
  }
  return found.all();
}

function chatCorrections(projectId: string, since: number): Candidate[] {
  const rules = getDb()
    .prepare(
      `SELECT r.message_id, r.session_id, r.sentence, r.asks_for_rule, r.created_at
         FROM chat_rules r JOIN sessions s ON s.id = r.session_id
        WHERE r.project_id = ? AND r.created_at >= ? AND s.deleted_at IS NULL
        ORDER BY r.created_at, r.rowid`,
    )
    .all(projectId, since) as Array<{
    message_id: string;
    session_id: string;
    sentence: string;
    asks_for_rule: number;
    created_at: number;
  }>;
  const asked = new Set(rules.filter((r) => r.asks_for_rule).map((r) => `chat:${r.message_id}`));
  const found = new Candidates(
    'chat_correction',
    (e) => e.length >= CHAT_CORRECTIONS || e.some((x) => asked.has(x.ref)),
  );
  // A sentence joins the proposal that has the same rule, whatever its words.
  const causes = proposalRows(projectId, { trigger: 'chat_correction' }).map((p) => p.source_id);
  for (const r of rules) {
    const words = normalizeRule(r.sentence);
    let cause = causes.find((c) => isSameRule(c, words));
    if (cause === undefined) causes.push((cause = words));
    found.add(cause, `a person says: ${r.sentence}`, {
      ref: `chat:${r.message_id}`,
      at: r.created_at,
      text: r.sentence,
      ...{ cardId: null, runId: null, sessionId: r.session_id },
    });
  }
  return found.all();
}

function escapedDefects(projectId: string, since: number): Candidate[] {
  const found = new Candidates('escaped_defect', (e) => e.length > 0);
  for (const link of listEscapedDefects({ projectId, minConfidence: 'high' })) {
    const at = Date.parse(link.decidedAt ?? link.createdAt);
    if (at < since) continue;
    const row = linkRow(getDb(), link.id)!;
    const [feature] = JSON.parse(row.cause_features) as string[];
    const [file] = JSON.parse(row.cause_files ?? '[]') as string[];
    const cause = feature
      ? `feature:${feature}`
      : file
        ? `area:${areaOf(file, null)}`
        : `card:${link.cause.cardId}`;
    const change = tidy(link.cause.cardTitle ?? 'a deleted card');
    found.add(cause, `defects got past the checks in ${cause.replace(':', ' ')}`, {
      ref: `defect:${link.id}`,
      at,
      text: tidy(
        `${ESCAPED_DEFECT_KIND_LABELS[link.defect.kind]} "${link.defect.title}", caused by "${change}"${file ? ` in ${file}` : ''}`,
      ),
      ...{ cardId: link.cause.cardId, runId: link.cause.finalizeRunId },
      sessionId: link.cause.sessionId,
    });
  }
  return found.all();
}

/** The words of an error summary, without what differs from one session to the next. */
function errorWords(summary: string): string {
  return normalizeRule(
    summary
      .replace(/\b[0-9a-f]{8}-[0-9a-f-]{27}\b/gi, ' ')
      // Only the last part of a path: the folders before it name the session.
      .replace(/(?:[\w.@~-]*\/)+([\w.@-]*)/g, ' $1 ')
      .replace(/\bsession-[0-9a-f]+\b/gi, ' ')
      .replace(/\b(?=[a-f]*\d)[0-9a-f]{7,}\b|\b\d{5,}\b/gi, ' '),
  );
}

/** Whether two root causes are one, although their words differ. */
function isSameCause(trigger: CheckProposalTrigger, a: string, b: string): boolean {
  if (a === b) return true;
  if (trigger === 'chat_correction') return isSameRule(a, b);
  if (trigger !== 'tool_error') return false;
  // A tool name has no "|", which separates the fields of the logged line.
  const [toolA, wordsA = ''] = a.split('|');
  const [toolB, wordsB = ''] = b.split('|');
  return toolA === toolB && isSameRule(wordsA, wordsB);
}

/** Only what agents reported: a warning of the Hub's own code is not a mistake in the project. */
function toolErrors(projectId: string, since: number): Candidate[] {
  // One occurrence per session, however often it retried.
  const found = new Candidates('tool_error', (e) => e.length >= TOOL_ERROR_SESSIONS);
  const errors = getDb()
    .prepare(
      `SELECT t.tool, t.action, t.exit, t.summary, t.observed_at, t.session_id,
              (SELECT k.id FROM kanban_cards k WHERE k.session_id = t.session_id LIMIT 1) AS card_id
         FROM tool_errors t JOIN sessions s ON s.id = t.session_id
        WHERE t.project_id = ? AND t.observed_at >= ? AND t.reported_by = 'agent'
          AND t.resolution NOT IN ('duplicate', 'preexisting') AND s.deleted_at IS NULL
        ORDER BY t.observed_at, t.rowid`,
    )
    .all(projectId, since) as Array<{
    tool: string;
    action: string;
    exit: string;
    summary: string;
    observed_at: number;
    session_id: string;
    card_id: string | null;
  }>;
  const causes = proposalRows(projectId, { trigger: 'tool_error' }).map((p) => p.source_id);
  for (const e of errors) {
    const summary = tidy(e.summary);
    const words = errorWords(summary);
    if (!words) continue;
    const own = `${tidy(e.tool).toLowerCase()}|${words}`;
    let cause = causes.find((c) => isSameCause('tool_error', c, own));
    if (cause === undefined) causes.push((cause = own));
    found.add(cause, `the tool ${tidy(e.tool)} fails: ${summary}`, {
      ref: `tool:${e.session_id}`,
      at: e.observed_at,
      text: tidy(`${e.tool}, ${e.action}: ${e.summary} (${e.exit})`),
      ...{ cardId: e.card_id, runId: null, sessionId: e.session_id },
    });
  }
  return found.all();
}

// ── What to do about it ───────────────────────────────────────────────────

/**
 * What is kept and logged of a run without a draft. Never what the run itself says: an
 * error can quote the prompt or the reply, which repeat what people wrote.
 */
function noteOn(answer: Exclude<RootCauseReflection, { outcome: 'proposed' }>): string | null {
  switch (answer.outcome) {
    case 'nothing':
      return null;
    case 'malformed':
      return 'The reply did not have the requested form.';
    case 'rejected':
      return 'The reply contained something a check may not say.';
    case 'failed':
      return answer.modelRan ? 'The model run failed.' : 'The model run could not be started.';
    default:
      return 'No engine is available for it.';
  }
}

interface Attempt {
  status: string;
  evidence_at: number;
  created_at: number;
}

const newestOf = (evidence: readonly CheckProposalEvidence[]): number =>
  Math.max(...evidence.map((e) => e.at));

/** Occurrences that a new proposal could be made from, given the last one for the root cause. */
function unsettled(
  evidence: CheckProposalEvidence[],
  last: CheckProposalRow | undefined,
  now: number,
): CheckProposalEvidence[] {
  if (!last) return evidence;
  if (last.dismissed_at !== null && now - last.dismissed_at < DISMISSED_QUIET_MS) return [];
  const settledAt = last.dismissed_at ?? last.shipped_at ?? 0;
  return evidence.filter((e) => e.at > settledAt);
}

function mayTry(candidate: Candidate, projectId: string, now: number): boolean {
  const attempts = getDb()
    .prepare(
      `SELECT root_cause, status, evidence_at, created_at FROM check_proposal_runs
        WHERE project_id = ? AND trigger_kind = ? ORDER BY created_at DESC, rowid DESC`,
    )
    .all(projectId, candidate.trigger) as Array<Attempt & { root_cause: string }>;
  const last = attempts.find((a) =>
    isSameCause(candidate.trigger, a.root_cause, candidate.rootCause),
  );
  if (!last) return true;
  if (now - last.created_at < RETRY_AFTER_MS) return false;
  // The model saw all of it and had no usable answer. A failed run saw nothing.
  const answered = last.status !== 'failed' && last.status !== 'running';
  return !answered || newestOf(candidate.evidence) > last.evidence_at;
}

function runsLeft(project: Project, now: number): number {
  const today = getDb()
    .prepare(
      `SELECT COUNT(*) FROM check_proposal_runs
        WHERE project_id = ? AND model_ran = 1 AND created_at >= ?`,
    )
    .pluck()
    .get(project.id, now - (now % DAY_MS)) as number;
  const { dailyCap } = resolveReflectorSettings(project);
  return Math.min(
    LEARNING_RUNS_PER_DAY - today,
    dailyCap - reflectorRunsToday(getDb(), project.id, new Date(now)),
  );
}

/** One pass over a project. */
export function runLearningTriggers(deps: LearningDeps, projectId: string): Promise<void> {
  return stayInOrg(() => runPass(deps, projectId));
}

/** Called in the organization of the project, and stays there over every await. */
async function runPass(deps: LearningDeps, projectId: string): Promise<void> {
  const mayRun = deps.mayRun ?? (() => hubJobMayRun('learning-triggers'));
  const enabled = (): Project | null => {
    const project = findOrgProject(projectId);
    return project && resolveReflectorSettings(project).enabled ? project : null;
  };
  const found = enabled();
  if (!found || !mayRun()) return;
  const project: Project = found;
  const stmts = getStmts();
  const broadcast = orgBroadcast(deps.broadcast);
  /** `storeTextFrom`, with what it announces sent once it is stored. */
  const store = (
    source: Omit<TextSource, 'projectId'>,
    write: (deps: CheckProposalDeps, project: Project) => void,
  ): boolean => {
    const events: Array<Parameters<typeof broadcast>[0]> = [];
    const stored = storeTextFrom({ projectId, ...source }, clock(), (current) =>
      write({ stmts, broadcast: (event) => void events.push(event) }, current),
    );
    events.forEach((event) => broadcast(event));
    return stored;
  };
  const map = project.cwd ? (await loadFeatureMap(project.cwd)).map : null;
  const clock = deps.now ?? Date.now;
  const now = clock();
  const since = now - LEARNING_WINDOW_MS;

  // Merges and cancelled cards this process did not hear of.
  sweepShippedCorrectionChecks(project, (id) => stmts.getSession.get(id) as SessionRow | undefined);
  closeAbandonedProposals(stmts, projectId, now);
  const proposals = proposalRows(projectId);
  // First what reached users, then what a person asked for.
  const toPropose = [
    ...escapedDefects(projectId, since),
    ...chatCorrections(projectId, since),
    ...qaFailures(projectId, since, map),
    ...reviewFindings(projectId, since, map),
    ...toolErrors(projectId, since),
  ].filter((candidate) => {
    const last = proposals.find(
      (p) => p.trigger_kind === candidate.trigger && p.source_id === candidate.rootCause,
    );
    if (last?.status === 'proposed' || last?.status === 'started') {
      store(candidate, (orgDeps) => addProposalEvidence(orgDeps, last.id, candidate.evidence));
      return false;
    }
    candidate.evidence = unsettled(candidate.evidence, last, now);
    return candidate.evidence.length > 0 && candidate.enough(candidate.evidence);
  });

  for (const candidate of toPropose) {
    // The setting and the day's limit can change while a model runs.
    if (!enabled() || !mayRun()) return;
    if (automaticWorkRefusal(project, 'learning', 'proposed checks')) return;
    if (!mayTry(candidate, projectId, now)) continue;
    if (runsLeft(project, now) <= 0) return;
    await propose(candidate);
  }

  async function propose({ trigger, rootCause, labels, ...all }: Candidate): Promise<void> {
    const runId = randomUUID();
    // The model gets nothing but the occurrences the proposal keeps, the label included:
    // their sessions decide who may read what it writes.
    const newest = [...all.evidence].sort((a, b) => b.at - a.at).slice(0, MAX_PROPOSAL_EVIDENCE);
    const source = { trigger, evidence: newest };
    // Counted before it starts, so that a crash cannot repeat it without end.
    const begun = store(source, () =>
      getDb()
        .prepare(
          `INSERT INTO check_proposal_runs
             (id, project_id, trigger_kind, root_cause, status, model_ran, evidence_at, created_at)
           VALUES (?, ?, ?, ?, 'running', 1, ?, ?)`,
        )
        .run(runId, projectId, trigger, rootCause, newestOf(newest), now),
    );
    if (!begun) return;
    const payer = newest.find((e) => e.sessionId)?.sessionId;
    let answer: RootCauseReflection;
    try {
      answer = await (deps.reflect ?? reflectOnRootCause)({
        ...{ project, trigger, label: labels.get(newest[0]!.ref)! },
        occurrences: newest.map((e) => e.text),
        ownerUserId: payer ? getSessionOwner(payer) : null,
      });
    } catch {
      answer = { outcome: 'failed', modelRan: true };
    }
    const note = answer.outcome === 'proposed' ? null : noteOn(answer);
    if (note) {
      console.warn(`[learning] ${projectId}: no check for ${trigger} (${answer.outcome}): ${note}`);
    }
    if (answer.outcome === 'no_engine' || answer.outcome === 'not_configured') {
      getDb().prepare('DELETE FROM check_proposal_runs WHERE id = ?').run(runId);
      return;
    }
    const modelRan = answer.outcome === 'proposed' || answer.modelRan ? 1 : 0;
    const stored = store(source, (orgDeps, current) => {
      if (answer.outcome === 'proposed') {
        createCheckProposal(orgDeps, current, {
          ...{ trigger, rootCause, evidence: newest, now },
          draft: answer.draft,
        });
      }
      getDb()
        .prepare(
          'UPDATE check_proposal_runs SET status = ?, model_ran = ?, detail = ? WHERE id = ?',
        )
        .run(answer.outcome, modelRan, note, runId);
    });
    if (!stored) {
      // The run still counts toward the day's limit. Nothing it was made from is kept.
      getDb()
        .prepare(
          `UPDATE check_proposal_runs
              SET status = 'discarded', model_ran = ?, root_cause = '', detail = NULL WHERE id = ?`,
        )
        .run(modelRan, runId);
    }
  }
}

/**
 * Starts listening for escaped defects. `sweep` goes over every project, and
 * `settled` resolves once the passes asked for so far are done: one at a time,
 * because two at once could both propose a check for the same root cause.
 */
export function startLearningTriggers(deps: LearningDeps): {
  stop: () => void;
  settled: () => Promise<void>;
  sweep: () => Promise<void>;
} {
  let work = Promise.resolve();
  const enqueue = (projectId: string): void => {
    const home = currentOrg();
    work = work
      .then(() => runInOrg(home, () => runLearningTriggers(deps, projectId)))
      .catch((err: unknown) => {
        console.error(`[learning] ${projectId}: the pass failed:`, err);
      });
  };
  let sweeping = false;
  return {
    stop: onEscapedDefect(({ link }) => enqueue(link.projectId)),
    settled: () => work,
    sweep: async () => {
      // A slow model must not pile up passes.
      if (sweeping) return;
      sweeping = true;
      for (const project of deps.getProjects()) enqueue(project.id);
      await work;
      sweeping = false;
    },
  };
}

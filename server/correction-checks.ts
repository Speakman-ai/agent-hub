/**
 * "Turn into a check": a user message or a reviewer finding becomes a session
 * that runs the `correction-to-check` skill, and each such session is recorded
 * in `correction_checks` so the correction is not lost when the chat ends.
 *
 * A record starts as `started`. It flips to `shipped` when the session's
 * branch merges: the server's broadcast observer sweeps a project's open
 * records on every PR-merge event and asks `sessionMergedAt`. The rule name
 * comes from the skill session itself (`PATCH
 * /api/sessions/:sessionId/correction-check`); a merge alone cannot say which
 * lint rule or check the change added.
 *
 * The table also holds the checks the Hub proposed (check-proposals.ts). Once a
 * person approved one it is read here like the others; its session is the one
 * that works on its card. Those nobody approved do not show up here.
 */
import { getDb } from './db.js';
import { sessionMergedAt } from './session-merge.js';
import type {
  AgentLookup,
  FinalizeReviewFindingRow,
  MessageRow,
  Project,
  SessionRow,
} from './types.js';

export const CORRECTION_CHECK_SKILL = 'correction-to-check';
export const CORRECTION_CHECK_SOURCE_TYPES = ['message', 'finding'] as const;
export type CorrectionCheckSourceType = (typeof CORRECTION_CHECK_SOURCE_TYPES)[number];
/** Who began it: a person, from one of the sources above, or an approved proposal of the Hub. */
export const CORRECTION_CHECK_ORIGINS = [...CORRECTION_CHECK_SOURCE_TYPES, 'proposal'] as const;
export const CORRECTION_CHECK_STATUSES = ['started', 'shipped'] as const;
export type CorrectionCheckStatus = (typeof CORRECTION_CHECK_STATUSES)[number];

/** Longest correction text passed to the skill session. */
export const MAX_CORRECTION_CHARS = 4_000;
export const MAX_RULE_NAME_CHARS = 200;

export interface CorrectionCheckRow {
  id: string;
  project_id: string;
  source_type: (typeof CORRECTION_CHECK_ORIGINS)[number];
  /** Message id, the persisted finding row id, or the id of the proposal itself. */
  source_id: string;
  /** Finding fingerprint (file + category); null for a message. */
  finding_key: string | null;
  /** Null for an approved proposal whose card has no session yet. */
  session_id: string | null;
  rule_name: string | null;
  status: CorrectionCheckStatus;
  created_by: string | null;
  created_at: number;
  shipped_at: number | null;
}

/** The skill's input contract (see the top of correction-to-check/SKILL.md). */
export interface CorrectionCheckInput {
  correction: string;
  file?: string;
  line?: number;
  category?: string;
}

export interface ResolvedCorrectionSource {
  project: Project;
  sourceType: CorrectionCheckSourceType;
  /** Message id or finding row id (never a reviewer thread id). */
  sourceId: string;
  findingKey: string | null;
  /** Session the message was sent in, or the session the reviewed run belongs to. */
  sourceSessionId: string | null;
  input: CorrectionCheckInput;
}

export class CorrectionCheckError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface CorrectionSourceDeps {
  getSession: (id: string) => SessionRow | undefined;
  getMessage: (id: string) => MessageRow | undefined;
  findAgent: (agentId: string) => AgentLookup | null;
  findProject: (projectId: string) => Project | null | undefined;
}

/** Remove `agenthub:ask:answer` fences: picker payloads, not the user's words. */
function stripAskAnswerFences(text: string): string {
  return text.replace(/```agenthub:ask:answer[\s\S]*?```/g, '').trim();
}

function capCorrection(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= MAX_CORRECTION_CHARS) return trimmed;
  return `${trimmed.slice(0, MAX_CORRECTION_CHARS - 3).trimEnd()}...`;
}

interface ThreadSnapshot {
  run_id: string;
  file_path: string;
  line_start: number | null;
  body: string;
}

/**
 * What a reviewer thread said, for findings recorded before `thread_id` was
 * kept. The live `reviewer_threads` row is wiped by the run's next review
 * pass, so fall back to the review-round timeline message, which keeps every
 * thread it rendered.
 */
function findThreadSnapshot(threadId: string): ThreadSnapshot | null {
  const db = getDb();
  const live = db
    .prepare('SELECT run_id, file_path, line_start, body FROM reviewer_threads WHERE id = ?')
    .get(threadId) as ThreadSnapshot | undefined;
  if (live) return live;
  const rows = db
    .prepare(
      `SELECT metadata FROM messages
        WHERE role = 'system'
          AND instr(metadata, 'finalize_review_round') > 0
          AND instr(metadata, ?) > 0
        LIMIT 5`,
    )
    .all(threadId) as Array<{ metadata: string | null }>;
  for (const row of rows) {
    try {
      const meta = JSON.parse(row.metadata ?? '') as {
        kind?: string;
        runId?: string;
        run_id?: string;
        threads?: Array<Record<string, unknown>>;
      };
      const runId = meta.runId ?? meta.run_id;
      if (meta.kind !== 'finalize_review_round' || !runId) continue;
      const t = meta.threads?.find((x) => x.id === threadId);
      if (!t || typeof t.file_path !== 'string' || typeof t.body !== 'string') continue;
      return {
        run_id: runId,
        file_path: t.file_path,
        line_start: typeof t.line_start === 'number' ? t.line_start : null,
        body: t.body,
      };
    } catch {
      // Not JSON; keep looking.
    }
  }
  return null;
}

function findFindingRow(sourceId: string): FinalizeReviewFindingRow | undefined {
  // The timeline knows the reviewer thread id; the card that suggests checks
  // for repeated findings knows the finding id. Accept either.
  const db = getDb();
  const direct = db
    .prepare(
      `SELECT * FROM finalize_review_findings
        WHERE id = ? OR thread_id = ?
        ORDER BY (id = ?) DESC, created_at DESC
        LIMIT 1`,
    )
    .get(sourceId, sourceId, sourceId) as FinalizeReviewFindingRow | undefined;
  if (direct) return direct;

  const thread = findThreadSnapshot(sourceId);
  if (!thread) return undefined;
  // The same pass wrote the thread and the finding with identical text, so
  // run + file + line + body picks it out. Prefer a row not yet linked.
  const legacy = db
    .prepare(
      `SELECT * FROM finalize_review_findings
        WHERE run_id = ? AND file_path = ? AND line_start IS ? AND body = ?
        ORDER BY (thread_id IS NULL) DESC, created_at DESC
        LIMIT 1`,
    )
    .get(thread.run_id, thread.file_path, thread.line_start, thread.body) as
    | FinalizeReviewFindingRow
    | undefined;
  if (legacy && !legacy.thread_id) {
    db.prepare('UPDATE finalize_review_findings SET thread_id = ? WHERE id = ?').run(
      sourceId,
      legacy.id,
    );
    return { ...legacy, thread_id: sourceId };
  }
  return legacy;
}

/**
 * Turn `{sourceType, sourceId}` into the project and the skill input. Throws
 * `CorrectionCheckError` (404 / 400) for a missing or unusable source.
 */
export function resolveCorrectionSource(
  deps: CorrectionSourceDeps,
  sourceType: CorrectionCheckSourceType,
  sourceId: string,
): ResolvedCorrectionSource {
  if (sourceType === 'message') {
    const message = deps.getMessage(sourceId);
    if (!message) throw new CorrectionCheckError(404, 'source_not_found', 'Message not found');
    if (message.role !== 'user') {
      throw new CorrectionCheckError(
        400,
        'source_not_user_message',
        'Only a user message can be turned into a check',
      );
    }
    const correction = capCorrection(stripAskAnswerFences(message.content ?? ''));
    if (!correction) {
      throw new CorrectionCheckError(400, 'empty_correction', 'The message has no text');
    }
    const session = deps.getSession(message.session_id);
    const found = session ? deps.findAgent(session.agent_id) : null;
    if (!session || !found) {
      throw new CorrectionCheckError(404, 'source_not_found', 'Message not found');
    }
    return {
      project: found.project,
      sourceType,
      sourceId: message.id,
      findingKey: null,
      sourceSessionId: session.id,
      input: { correction },
    };
  }

  const finding = findFindingRow(sourceId);
  const project = finding ? deps.findProject(finding.project_id) : null;
  if (!finding || !project) {
    throw new CorrectionCheckError(404, 'source_not_found', 'Review finding not found');
  }
  const correction = capCorrection(finding.body ?? '');
  if (!correction) {
    throw new CorrectionCheckError(400, 'empty_correction', 'The finding has no text');
  }
  const input: CorrectionCheckInput = { correction };
  if (finding.file_path?.trim()) input.file = finding.file_path.trim();
  if (finding.line_start != null) input.line = finding.line_start;
  if (finding.category && finding.category !== 'uncategorized') input.category = finding.category;
  const run = getDb()
    .prepare('SELECT session_id FROM finalize_runs WHERE id = ?')
    .get(finding.run_id) as { session_id: string | null } | undefined;
  return {
    project,
    sourceType,
    sourceId: finding.id,
    findingKey: finding.fingerprint,
    sourceSessionId: run?.session_id ?? null,
    input,
  };
}

/**
 * First message of the check session. The skill owns the method; this only
 * hands it the input block and asks for the rule name to be recorded.
 * Deterministic for a given source, so a double click reuses one session.
 */
export function buildCorrectionCheckPrompt(source: ResolvedCorrectionSource): string {
  const origin =
    source.sourceType === 'message'
      ? 'a user message'
      : `a review finding${source.input.file ? ` on \`${source.input.file}\`` : ''}`;
  return [
    `Turn this correction into a check. It comes from ${origin}.`,
    '',
    '```json',
    JSON.stringify(source.input, null, 2),
    '```',
    '',
    'Once the check has a name (the lint rule id, script step, or test name), record it:',
    '`ah-api.sh PATCH "/api/sessions/$AGENT_HUB_SESSION_ID/correction-check" -d \'{"ruleName":"<name>"}\'`',
  ].join('\n');
}

export function correctionCheckSessionName(source: ResolvedCorrectionSource): string {
  const line = source.input.correction.split('\n')[0]?.trim() ?? '';
  const head = line.length > 50 ? `${line.slice(0, 47).trimEnd()}...` : line;
  return `Check: ${head || 'correction'}`;
}

export function insertCorrectionCheck(row: {
  id: string;
  projectId: string;
  sourceType: CorrectionCheckSourceType;
  sourceId: string;
  findingKey: string | null;
  sessionId: string;
  createdBy: string | null;
  now?: number;
}): CorrectionCheckRow {
  getDb()
    .prepare(
      `INSERT INTO correction_checks
         (id, project_id, source_type, source_id, finding_key, session_id, status, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'started', ?, ?)
       ON CONFLICT(session_id) DO NOTHING`,
    )
    .run(
      row.id,
      row.projectId,
      row.sourceType,
      row.sourceId,
      row.findingKey,
      row.sessionId,
      row.createdBy,
      row.now ?? Date.now(),
    );
  return getCorrectionCheckForSession(row.sessionId)!;
}

/** Checks someone wants built, with the session that builds each. */
const CHECKS = `
  SELECT * FROM (
    SELECT c.id, c.project_id, c.source_type, c.finding_key,
           -- The root cause of a proposal can hold words of a private chat.
           CASE c.source_type WHEN 'proposal' THEN c.id ELSE c.source_id END AS source_id,
           COALESCE(c.session_id, k.session_id) AS session_id,
           c.rule_name, c.status, c.created_by, c.created_at, c.shipped_at, c.approved_at
      FROM correction_checks c LEFT JOIN kanban_cards k ON k.id = c.card_id
     WHERE c.status IN ('started', 'shipped'))`;

type StoredCheck = CorrectionCheckRow & { approved_at: number | null };

const toCheck = ({ approved_at: _, ...row }: StoredCheck): CorrectionCheckRow => row;

export function getCorrectionCheckForSession(sessionId: string): CorrectionCheckRow | null {
  const row = getDb()
    .prepare(`${CHECKS} WHERE session_id = ? ORDER BY source_type = 'proposal' LIMIT 1`)
    .get(sessionId) as StoredCheck | undefined;
  return row ? toCheck(row) : null;
}

/** Whether the card is for a proposed check that no person has approved. Nothing may start it. */
export function cardAwaitsCheckApproval(cardId: string): boolean {
  return (
    getDb()
      .prepare(`SELECT 1 FROM correction_checks WHERE card_id = ? AND status = 'proposed'`)
      .get(cardId) !== undefined
  );
}

export const CHECK_NEEDS_APPROVAL =
  'This card is for a proposed check. Approve it under Proposed checks on the Skills page first.';

export function listCorrectionChecks(projectId: string, limit = 200): CorrectionCheckRow[] {
  const rows = getDb()
    .prepare(`${CHECKS} WHERE project_id = ? ORDER BY created_at DESC, id DESC LIMIT ?`)
    .all(projectId, limit) as StoredCheck[];
  return rows.map(toCheck);
}

export function setCorrectionCheckRuleName(
  sessionId: string,
  ruleName: string,
): CorrectionCheckRow | null {
  const check = getCorrectionCheckForSession(sessionId);
  if (!check) return null;
  getDb()
    .prepare('UPDATE correction_checks SET rule_name = ? WHERE id = ?')
    .run(ruleName, check.id);
  return getCorrectionCheckForSession(sessionId);
}

/**
 * Mark every `started` record in the project whose session's work merged.
 * Returns the records that flipped.
 */
export function sweepShippedCorrectionChecks(
  project: Pick<Project, 'id' | 'gitHost'>,
  getSession: (id: string) => Pick<SessionRow, 'id' | 'worktree_branch'> | undefined,
): CorrectionCheckRow[] {
  const db = getDb();
  const open = db
    .prepare(`${CHECKS} WHERE project_id = ? AND status = 'started'`)
    .all(project.id) as StoredCheck[];
  const shipped: CorrectionCheckRow[] = [];
  const mark = db.prepare(
    `UPDATE correction_checks SET status = 'shipped', shipped_at = ?
      WHERE id = ? AND status = 'started'`,
  );
  for (const row of open) {
    const session = row.session_id && getSession(row.session_id);
    if (!session) continue;
    const mergedAt = sessionMergedAt(session, project);
    // A merge from before the approval was other work of the session.
    if (mergedAt == null || mergedAt < (row.approved_at ?? 0)) continue;
    if (mark.run(mergedAt, row.id).changes > 0) {
      shipped.push({ ...toCheck(row), status: 'shipped', shipped_at: mergedAt });
    }
  }
  return shipped;
}

/** The project a broadcast reports a merge for, else null. */
export function correctionCheckMergeProjectFor(data: Record<string, unknown>): string | null {
  const projectId = typeof data.projectId === 'string' ? data.projectId : null;
  if (!projectId) return null;
  if (data.type === 'native_pr_update' && data.action === 'merged') return projectId;
  if (data.type === 'webhook_pr_merged') return projectId;
  return null;
}

export function observeBroadcastForCorrectionChecks(
  data: Record<string, unknown>,
  deps: {
    findProject: (id: string) => Project | null | undefined;
    getSession: (id: string) => SessionRow | undefined;
  },
): CorrectionCheckRow[] {
  const projectId = correctionCheckMergeProjectFor(data);
  if (!projectId) return [];
  const project = deps.findProject(projectId);
  if (!project) return [];
  return sweepShippedCorrectionChecks(project, deps.getSession);
}

import path from 'path';
import { randomUUID } from 'crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { withFileLockSync } from './file-lock.js';
import { applyCreditToEntry, type CreditStillPending } from './entry-credit.js';
import { isSkillAllowed } from './agent-skills-list.js';
import { loadSkillBody, type LoadedSkillBody, type SkillInvokePaths } from './skill-invoke.js';
import {
  detectTagBlockInLastFence,
  extractJsonFromTagBody,
  stripFencedCodeBlockBodies,
} from './action-block-parsing.js';
import {
  addSkillLesson,
  bumpLessonCounterInStore,
  previewSkillLessons,
  readSkillLessonStore,
  reconcileSkillLessons,
  renderSkillLessons,
  setSkillLessonStatus,
  skillLessonsStorePath,
  writeSkillLessonStore,
  type SkillLessonCounter,
  type SkillLessonEntry,
  type SkillLessonStore,
} from './skill-lessons.js';

export const SKILL_IMPROVEMENT_TAG = 'agenthub:skill-improvement';
export const SKILL_IMPROVEMENT_PENDING_DIR = '.agenthub';
export const SKILL_IMPROVEMENT_PENDING_FILE = 'pending-skill-improvements.jsonl';
const MAX_ENTRY_CHARS = 1200;

export interface SkillImprovementTask {
  name: string;
  entry: string;
}

export type SkillImprovementStatus = 'pending' | 'approved' | 'rejected';

/** Who proposed a lesson: the working agent itself, or the reflector after a failed session. */
export type SkillImprovementOrigin = 'agent' | 'reflector';

export type ReflectorTriggerKind = 'fix_no_progress' | 'repeated_review_finding' | 'qa_finding';

/**
 * Why the reflector proposed a lesson. Open-ended on purpose: later passes
 * (eval results, for one) add keys beside these.
 */
export type LessonEvalVerdict = 'pass' | 'fail' | 'ungraded';

export interface LessonEvalCase {
  evalId: string;
  /** Verdict of the with-skill variant on the skill as it is now; null if the call errored. */
  without: LessonEvalVerdict | null;
  /** Verdict of the with-skill variant with the lesson applied; null if the call errored. */
  with: LessonEvalVerdict | null;
  /** Passed without the lesson and failed with it. */
  regression: boolean;
}

/**
 * The skill's evals run on the skill as it is and on the skill with this
 * lesson applied, in one request. Evidence for a person deciding; nothing
 * reads it to approve or reject. The hashes say what it was computed for, so
 * a reader can tell when it no longer describes the pending change.
 */
export interface LessonEvalEvidence {
  status: 'complete' | 'failed';
  computedAt: string;
  /** sha256 of SKILL.md on disk when the run started. */
  skillHash: string;
  /** sha256 of the lesson text. */
  lessonHash: string;
  /** Hash of the eval definitions that ran. */
  evalsHash: string;
  /** Merge target the candidate was built with; null means added as a new lesson. */
  mergeIntoLessonId: string | null;
  engine: string | null;
  model: string | null;
  triggeredBy: string | null;
  /** Why the run could not complete (redacted, capped). Set when status is failed. */
  error?: string;
  withoutRunId?: string | null;
  withRunId?: string | null;
  total?: number;
  /** Graded cases that ran on both sides: the denominator of both counts. */
  graded?: number;
  withLessonPassed?: number;
  withoutLessonPassed?: number;
  /** Eval ids that passed without the lesson and failed with it. */
  regressions?: string[];
  /** Eval ids that failed without the lesson and passed with it. */
  newlyPassing?: string[];
  /** Eval ids whose with-skill call errored on either side; not counted. */
  notRun?: string[];
  cases?: LessonEvalCase[];
}

/** Evidence any pending record can carry, whoever proposed it. */
export interface SkillImprovementEvidenceBase {
  evals?: LessonEvalEvidence;
  [key: string]: unknown;
}

export interface SkillImprovementEvidence extends SkillImprovementEvidenceBase {
  triggerKind: ReflectorTriggerKind;
  /** Finalize run id, or the QA run id for a QA finding. */
  triggerRef: string | null;
  /** The failure or finding the trigger fired on, redacted and capped. */
  summary: string;
  fixRoundCount: number | null;
  /** Lesson ids that were injected into the triggering session. */
  injectedLessonIds: string[];
  /** MEMORY.md entry ids that were injected into the triggering session. */
  injectedMemoryIds?: string[];
  /** Trace text the proposal is based on, as quoted by the reflector (redacted). */
  traceExcerpt: string;
  /** False when the quoted excerpt was not found in what the reflector was shown. */
  traceExcerptFound: boolean;
  /** The reflector thinks a lint rule, type or test could catch this instead of a lesson. */
  enforceable: boolean;
  checkSuggestion: string | null;
  reflectorRunId: string;
  [key: string]: unknown;
}

export interface SkillImprovementRecord {
  id: string;
  skillId: string;
  source: 'project' | 'global';
  entry: string;
  status: SkillImprovementStatus;
  createdAt: string;
  /** Session that suggested the lesson — the provenance link reviewers use. */
  sessionId?: string | null;
  /** Agent that suggested the lesson. */
  agentId?: string | null;
  /** Set when the record leaves `pending` (approve or reject). */
  reviewedAt?: string | null;
  /** Optional reviewer-supplied reason, kept for audit (reject only). */
  rejectReason?: string | null;
  /** Lesson entry the approval created or merged into. */
  lessonId?: string | null;
  /** Set when approval merged into an existing lesson (same text, or the reviewer's choice). */
  mergedIntoLessonId?: string | null;
  /** Absent on records written before the reflector existed; treat as `agent`. */
  origin?: SkillImprovementOrigin;
  /** Reflector proposals carry the trigger evidence; any record can carry `evals`. */
  evidence?: SkillImprovementEvidence | SkillImprovementEvidenceBase | null;
}

/** @deprecated Alias kept for callers written against the capture-only phase. */
export type PendingSkillImprovementRecord = SkillImprovementRecord;

export interface SkillImprovementMalformed {
  error: 'malformed';
  detail: string;
}

export interface HandleSkillImprovementArgs {
  rawBlock: string;
  paths: SkillInvokePaths;
  allowedSkills?: string[] | null;
  loadedSkillIds: Iterable<string>;
  /**
   * Where the suggestion came from. Stored on the pending record so reviewers
   * can jump to the originating session transcript — the affordance that lets
   * a human distinguish a legitimate lesson from injected instructions the
   * agent merely *read* during the session.
   */
  provenance?: { sessionId?: string | null; agentId?: string | null };
}

export interface HandleSkillImprovementResult {
  ok: boolean;
  markdown: string;
  observation: string;
  /** Set on success so callers can broadcast/report the stored record. */
  record?: SkillImprovementRecord;
}

export function detectSkillImprovementBlock(text: string): string | null {
  if (typeof text !== 'string' || !text.trim()) return null;
  const scanned = stripFencedCodeBlockBodies(text);
  const re = new RegExp(
    `<${SKILL_IMPROVEMENT_TAG}>\\s*[\\s\\S]*?\\s*</${SKILL_IMPROVEMENT_TAG}>`,
    'gi',
  );
  let match: RegExpExecArray | null;
  let last: string | null = null;
  while ((match = re.exec(scanned)) !== null) {
    last = match[0];
  }
  if (last) {
    let originalLast: string | null = null;
    while ((match = re.exec(text)) !== null) {
      originalLast = match[0];
    }
    return originalLast ?? last;
  }
  return detectTagBlockInLastFence(text, SKILL_IMPROVEMENT_TAG);
}

function normalizeEntry(raw: string): string {
  return raw
    .replace(/\r/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join(' ');
}

function withSkillFileLock<T>(skillMdPath: string, fn: () => T): T {
  return withFileLockSync(skillMdPath, fn, 'skill improvement');
}

function loadedSkillIdsContain(loadedSkillIds: Iterable<string>, skillName: string): boolean {
  for (const loadedSkillId of loadedSkillIds) {
    if (loadedSkillId === skillName) return true;
  }
  return false;
}

function writableSkillBaseDir(skillDirOrMdPath: string, isFlatMarkdownSkill: boolean): string {
  return isFlatMarkdownSkill ? path.dirname(skillDirOrMdPath) : skillDirOrMdPath;
}

export function pendingSkillImprovementStorePath(
  skillDirOrMdPath: string,
  isFlatMarkdownSkill = false,
): string {
  return path.join(
    writableSkillBaseDir(skillDirOrMdPath, isFlatMarkdownSkill),
    SKILL_IMPROVEMENT_PENDING_DIR,
    SKILL_IMPROVEMENT_PENDING_FILE,
  );
}

function writePendingSkillImprovement(
  pendingStorePath: string,
  record: SkillImprovementRecord,
): void {
  mkdirSync(path.dirname(pendingStorePath), { recursive: true });
  withSkillFileLock(pendingStorePath, () => {
    appendFileSync(pendingStorePath, `${JSON.stringify(record)}\n`);
  });
}

/**
 * Read every improvement record in a skill's JSONL store (all statuses, in
 * append order). Malformed lines are skipped — the store is append-only and a
 * torn write must not make the whole queue unreadable.
 */
export function readSkillImprovements(pendingStorePath: string): SkillImprovementRecord[] {
  if (!existsSync(pendingStorePath)) return [];
  let raw: string;
  try {
    raw = readFileSync(pendingStorePath, 'utf-8');
  } catch {
    return [];
  }
  const out: SkillImprovementRecord[] = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line) as unknown;
      if (
        rec &&
        typeof rec === 'object' &&
        typeof (rec as SkillImprovementRecord).id === 'string' &&
        typeof (rec as SkillImprovementRecord).entry === 'string'
      ) {
        out.push(rec as SkillImprovementRecord);
      }
    } catch {
      /* skip torn/garbage line */
    }
  }
  return out;
}

export type ReviewSkillImprovementErrorCode =
  | 'skill_not_found'
  | 'default_readonly'
  | 'improvement_not_found'
  | 'already_reviewed'
  | 'merge_target_invalid'
  | 'requires_person'
  | 'io';

export type ReviewSkillImprovementResult =
  | { ok: true; record: SkillImprovementRecord; skillMdPath: string }
  | { ok: false; code: ReviewSkillImprovementErrorCode; error: string };

export interface ReviewSkillImprovementArgs {
  skillId: string;
  improvementId: string;
  action: 'approve' | 'reject';
  /** Optional reviewer note, persisted on reject for audit. */
  reason?: string;
  paths: SkillInvokePaths;
  now?: Date;
  /**
   * Lesson the reviewer chose to merge this suggestion into (from the
   * similar-lesson suggestions). Without it the lesson is appended unless an
   * active lesson has the same text.
   */
  mergeIntoLessonId?: string | null;
  /**
   * True when the request carried a verified login (see `isPersonRequest`),
   * never inferred from missing credentials. Reflector proposals can only be approved by a person, so no
   * agent run, the reflector included, can promote one.
   */
  reviewerIsPerson?: boolean;
}

interface WritableSkill {
  skillMdPath: string;
  pendingStorePath: string;
  lessonsStorePath: string;
  source: 'project' | 'global';
}

type ResolveWritableSkillResult =
  | { ok: true; skill: WritableSkill }
  | { ok: false; code: 'skill_not_found' | 'default_readonly'; error: string };

function resolveWritableSkill(
  skillId: string,
  paths: SkillInvokePaths,
): ResolveWritableSkillResult {
  const loaded = loadSkillBody(skillId, paths);
  if (!loaded) {
    return {
      ok: false,
      code: 'skill_not_found',
      error: `Skill "${skillId}" was not found in project/global skill directories.`,
    };
  }
  if (loaded.source === 'default') {
    return {
      ok: false,
      code: 'default_readonly',
      error: `Skill "${skillId}" is a bundled default skill; its lessons are read-only.`,
    };
  }
  const isFlat = Boolean(loaded.skillTitle);
  return {
    ok: true,
    skill: {
      skillMdPath: isFlat ? loaded.skillDir : path.join(loaded.skillDir, 'SKILL.md'),
      pendingStorePath: pendingSkillImprovementStorePath(loaded.skillDir, isFlat),
      lessonsStorePath: skillLessonsStorePath(loaded.skillDir, isFlat),
      source: loaded.source,
    },
  };
}

/**
 * Read-modify-write of a skill's lesson store and its SKILL.md lessons
 * section under the store's file lock. SKILL.md is read from disk (never the
 * 32KB-capped loadSkillBody copy), reconciled into the store so hand edits
 * survive, mutated by `fn`, then re-rendered. SKILL.md is written before the
 * store: if the store write is lost, the next reconcile re-imports the
 * rendered bullet by id instead of retiring an entry the file never showed.
 */
function mutateSkillLessons<T>(
  skill: WritableSkill,
  skillId: string,
  now: Date | undefined,
  fn: (store: SkillLessonStore) => T,
  /** False when `fn` refused the operation; nothing is written then. */
  shouldCommit: (result: T) => boolean,
): T {
  mkdirSync(path.dirname(skill.lessonsStorePath), { recursive: true });
  return withSkillFileLock(skill.lessonsStorePath, () => {
    const rawSkillMd = readFileSync(skill.skillMdPath, 'utf-8');
    const before = readSkillLessonStore(skill.lessonsStorePath, skillId);
    const { store } = reconcileSkillLessons(rawSkillMd, before, { now });
    const result = fn(store);
    if (!shouldCommit(result)) return result;
    const rendered = renderSkillLessons(rawSkillMd, store);
    if (rendered !== rawSkillMd) writeFileSync(skill.skillMdPath, rendered);
    if (JSON.stringify(store) !== JSON.stringify(before)) {
      writeSkillLessonStore(skill.lessonsStorePath, store);
    }
    return result;
  });
}

/**
 * Promote (approve) or discard (reject) one pending improvement.
 *
 * Approve adds the lesson as a stored entry (merging only into a lesson with
 * the same text or the one the reviewer chose), re-renders the skill's `## Learned
 * Lessons` section, and marks the JSONL record `approved` with the lesson id.
 * Reject only marks the record. Both run inside the pending store's file lock
 * so concurrent reviews and capture appends serialize.
 */
export function reviewSkillImprovement(
  args: ReviewSkillImprovementArgs,
): ReviewSkillImprovementResult {
  const resolved = resolveWritableSkill(args.skillId, args.paths);
  if (!resolved.ok) return resolved;
  const skill = resolved.skill;
  const pendingStorePath = skill.pendingStorePath;

  try {
    return withSkillFileLock(pendingStorePath, (): ReviewSkillImprovementResult => {
      const records = readSkillImprovements(pendingStorePath);
      const idx = records.findIndex((r) => r.id === args.improvementId);
      if (idx === -1) {
        return {
          ok: false,
          code: 'improvement_not_found',
          error: `Improvement "${args.improvementId}" was not found for skill "${args.skillId}".`,
        };
      }
      const record = records[idx]!;
      if (record.status !== 'pending') {
        return {
          ok: false,
          code: 'already_reviewed',
          error: `Improvement "${args.improvementId}" was already ${record.status}.`,
        };
      }
      if (
        args.action === 'approve' &&
        record.origin === 'reflector' &&
        args.reviewerIsPerson !== true
      ) {
        return {
          ok: false,
          code: 'requires_person',
          error:
            'Reflector proposals must be approved by a person signed in with a login. API keys, session keys and the no-login local mode cannot approve them; reject it or sign in.',
        };
      }

      let lessonFields: Pick<SkillImprovementRecord, 'lessonId' | 'mergedIntoLessonId'> = {};
      if (args.action === 'approve') {
        // Idempotent across a torn approve (SKILL.md/store written, record
        // still pending): addSkillLesson finds the entry by improvement id or
        // by identical imported text rather than adding a second bullet.
        const outcome = mutateSkillLessons(
          skill,
          args.skillId,
          args.now,
          (store) =>
            addSkillLesson(
              store,
              {
                text: record.entry,
                improvementId: record.id,
                sessionId: record.sessionId ?? null,
                agentId: record.agentId ?? null,
              },
              { now: args.now, mergeIntoLessonId: args.mergeIntoLessonId ?? null },
            ),
          (outcome) => outcome.kind !== 'merge_target_invalid',
        );
        if (outcome.kind === 'merge_target_invalid') {
          return {
            ok: false,
            code: 'merge_target_invalid',
            error: `Lesson "${outcome.lessonId}" is not an active lesson of skill "${args.skillId}".`,
          };
        }
        lessonFields = {
          lessonId: outcome.entry.id,
          mergedIntoLessonId: outcome.kind === 'merged' ? outcome.entry.id : null,
        };
      }

      const reviewed: SkillImprovementRecord = {
        ...record,
        ...lessonFields,
        status: args.action === 'approve' ? 'approved' : 'rejected',
        reviewedAt: (args.now ?? new Date()).toISOString(),
        ...(args.action === 'reject' && args.reason?.trim()
          ? { rejectReason: args.reason.trim().slice(0, MAX_ENTRY_CHARS) }
          : {}),
      };
      records[idx] = reviewed;
      writeFileSync(pendingStorePath, records.map((r) => `${JSON.stringify(r)}\n`).join(''));
      return { ok: true, record: reviewed, skillMdPath: skill.skillMdPath };
    });
  } catch (err) {
    return { ok: false, code: 'io', error: (err as Error).message };
  }
}

export type LessonCandidateResult =
  | {
      ok: true;
      record: SkillImprovementRecord;
      loaded: LoadedSkillBody;
      /** SKILL.md exactly as it is on disk. */
      rawSkillMd: string;
      /** SKILL.md as the next lesson write would render it, without this lesson. */
      currentSkillMd: string;
      /** SKILL.md as approving this lesson would render it. */
      candidateSkillMd: string;
    }
  | {
      ok: false;
      code:
        | 'skill_not_found'
        | 'default_readonly'
        | 'improvement_not_found'
        | 'already_reviewed'
        | 'merge_target_invalid'
        | 'io';
      error: string;
    };

/**
 * The skill text with and without a pending lesson, built the way approval
 * builds it (reconcile, add or merge, render) but on a copy: nothing is
 * written. Both texts go through the same render so the only difference
 * between them is the lesson.
 */
export function buildLessonCandidate(args: {
  skillId: string;
  improvementId: string;
  paths: SkillInvokePaths;
  mergeIntoLessonId?: string | null;
  now?: Date;
}): LessonCandidateResult {
  const resolved = resolveWritableSkill(args.skillId, args.paths);
  if (!resolved.ok) return resolved;
  const skill = resolved.skill;
  try {
    const record = readSkillImprovements(skill.pendingStorePath).find(
      (r) => r.id === args.improvementId,
    );
    if (!record) {
      return {
        ok: false,
        code: 'improvement_not_found',
        error: `Improvement "${args.improvementId}" was not found for skill "${args.skillId}".`,
      };
    }
    if (record.status !== 'pending') {
      return {
        ok: false,
        code: 'already_reviewed',
        error: `Improvement "${args.improvementId}" was already ${record.status}.`,
      };
    }
    const loaded = loadSkillBody(args.skillId, args.paths);
    if (!loaded) {
      return { ok: false, code: 'skill_not_found', error: `Skill "${args.skillId}" not found.` };
    }
    const rawSkillMd = readFileSync(skill.skillMdPath, 'utf-8');
    const stored = readSkillLessonStore(skill.lessonsStorePath, args.skillId);
    const { store } = reconcileSkillLessons(rawSkillMd, stored, { now: args.now });
    const currentSkillMd = renderSkillLessons(rawSkillMd, store);
    const outcome = addSkillLesson(
      store,
      {
        text: record.entry,
        improvementId: record.id,
        sessionId: record.sessionId ?? null,
        agentId: record.agentId ?? null,
      },
      { now: args.now, mergeIntoLessonId: args.mergeIntoLessonId ?? null },
    );
    if (outcome.kind === 'merge_target_invalid') {
      return {
        ok: false,
        code: 'merge_target_invalid',
        error: `Lesson "${outcome.lessonId}" is not an active lesson of skill "${args.skillId}".`,
      };
    }
    return {
      ok: true,
      record,
      loaded,
      rawSkillMd,
      currentSkillMd,
      candidateSkillMd: renderSkillLessons(rawSkillMd, store),
    };
  } catch (err) {
    return { ok: false, code: 'io', error: (err as Error).message };
  }
}

export type SetEvalEvidenceResult =
  | { ok: true; record: SkillImprovementRecord }
  | {
      ok: false;
      code:
        | 'skill_not_found'
        | 'default_readonly'
        | 'improvement_not_found'
        | 'already_reviewed'
        | 'io';
      error: string;
    };

/**
 * Store eval evidence on a pending record. Only `evidence.evals` changes:
 * the status and every other field are kept, so evidence can never approve,
 * reject or otherwise move a lesson. A record reviewed while the run was in
 * flight is left alone.
 */
export function setSkillImprovementEvalEvidence(args: {
  skillId: string;
  improvementId: string;
  paths: SkillInvokePaths;
  evals: LessonEvalEvidence;
}): SetEvalEvidenceResult {
  const resolved = resolveWritableSkill(args.skillId, args.paths);
  if (!resolved.ok) return resolved;
  const pendingStorePath = resolved.skill.pendingStorePath;
  try {
    return withSkillFileLock(pendingStorePath, (): SetEvalEvidenceResult => {
      const records = readSkillImprovements(pendingStorePath);
      const idx = records.findIndex((r) => r.id === args.improvementId);
      if (idx === -1) {
        return {
          ok: false,
          code: 'improvement_not_found',
          error: `Improvement "${args.improvementId}" was not found for skill "${args.skillId}".`,
        };
      }
      const record = records[idx]!;
      if (record.status !== 'pending') {
        return {
          ok: false,
          code: 'already_reviewed',
          error: `Improvement "${args.improvementId}" was already ${record.status}.`,
        };
      }
      const updated: SkillImprovementRecord = {
        ...record,
        evidence: { ...(record.evidence ?? {}), evals: args.evals },
        status: record.status,
      };
      records[idx] = updated;
      writeFileSync(pendingStorePath, records.map((r) => `${JSON.stringify(r)}\n`).join(''));
      return { ok: true, record: updated };
    });
  } catch (err) {
    return { ok: false, code: 'io', error: (err as Error).message };
  }
}

export type SkillLessonErrorCode =
  | 'skill_not_found'
  | 'default_readonly'
  | 'lesson_not_found'
  | 'io';

export type SkillLessonResult =
  | { ok: true; lesson: SkillLessonEntry }
  | { ok: false; code: SkillLessonErrorCode; error: string };

/**
 * Lessons of one skill as they stand after reconciling with SKILL.md, without
 * writing anything. Ids of not-yet-migrated bullets are derived from their
 * text, so they match what the next write assigns.
 */
export function listSkillLessons(
  skillDirOrMdPath: string,
  isFlatMarkdownSkill: boolean,
  skillId: string,
): SkillLessonEntry[] {
  const skillMdPath = isFlatMarkdownSkill
    ? skillDirOrMdPath
    : path.join(skillDirOrMdPath, 'SKILL.md');
  if (!existsSync(skillMdPath)) return [];
  const store = readSkillLessonStore(
    skillLessonsStorePath(skillDirOrMdPath, isFlatMarkdownSkill),
    skillId,
  );
  return previewSkillLessons(readFileSync(skillMdPath, 'utf-8'), store);
}

function updateSkillLesson(
  skillId: string,
  lessonId: string,
  paths: SkillInvokePaths,
  now: Date | undefined,
  fn: (store: SkillLessonStore) => SkillLessonEntry | null,
): SkillLessonResult {
  const resolved = resolveWritableSkill(skillId, paths);
  if (!resolved.ok) return resolved;
  try {
    const lesson = mutateSkillLessons(resolved.skill, skillId, now, fn, (l) => l !== null);
    if (!lesson) {
      return {
        ok: false,
        code: 'lesson_not_found',
        error: `Lesson "${lessonId}" was not found for skill "${skillId}".`,
      };
    }
    return { ok: true, lesson };
  } catch (err) {
    return { ok: false, code: 'io', error: (err as Error).message };
  }
}

/**
 * Retire (hide from SKILL.md, keep in the store) or restore a lesson. A human
 * action from the Skills page; nothing retires lessons automatically.
 */
export function setSkillLessonStatusForSkill(args: {
  skillId: string;
  lessonId: string;
  status: 'active' | 'retired';
  paths: SkillInvokePaths;
  actor?: string | null;
  now?: Date;
}): SkillLessonResult {
  return updateSkillLesson(args.skillId, args.lessonId, args.paths, args.now, (store) =>
    setSkillLessonStatus(store, args.lessonId, args.status, { now: args.now, actor: args.actor }),
  );
}

/**
 * Increment a lesson's helpful or harmful counter. The ids are the
 * `[lesson-xxxxxxxx]` markers rendered into SKILL.md, so a caller that saw
 * the skill at prompt time can credit the lessons it carried.
 */
export function bumpSkillLessonCounter(args: {
  skillId: string;
  lessonId: string;
  counter: SkillLessonCounter;
  by?: number;
  paths: SkillInvokePaths;
}): SkillLessonResult {
  return updateSkillLesson(args.skillId, args.lessonId, args.paths, undefined, (store) =>
    bumpLessonCounterInStore(store, args.lessonId, args.counter, args.by ?? 1),
  );
}

/**
 * Count `sessionId`'s outcome on each listed lesson of the skill at
 * `skillDir` (a directory, or the `.md` file of a flat skill). Retired and
 * unknown lessons and lessons that already counted the session are skipped.
 * Returns the ids that were bumped. Used by outcome crediting, which
 * recorded the skill's location when the session loaded it.
 */
export function bumpSkillLessonCountersAt(args: {
  skillDir: string;
  isFlat: boolean;
  skillId: string;
  lessonIds: readonly string[];
  counter: SkillLessonCounter;
  sessionId: string;
  stillPending: CreditStillPending;
}): string[] {
  if (!args.lessonIds.length) return [];
  const skill: WritableSkill = {
    skillMdPath: args.isFlat ? args.skillDir : path.join(args.skillDir, 'SKILL.md'),
    pendingStorePath: pendingSkillImprovementStorePath(args.skillDir, args.isFlat),
    lessonsStorePath: skillLessonsStorePath(args.skillDir, args.isFlat),
    source: 'project',
  };
  if (!existsSync(skill.skillMdPath)) return [];
  const wanted = new Set(args.lessonIds);
  return mutateSkillLessons(
    skill,
    args.skillId,
    undefined,
    (store) =>
      store.entries
        .filter(
          (e) =>
            wanted.has(e.id) &&
            applyCreditToEntry(e, args.counter, args.sessionId, args.stillPending),
        )
        .map((e) => e.id),
    (bumped) => bumped.length > 0,
  );
}

export function parseSkillImprovementBlock(
  raw: string,
): SkillImprovementTask | SkillImprovementMalformed {
  if (typeof raw !== 'string' || !raw.trim()) {
    return { error: 'malformed', detail: 'Empty skill improvement block payload' };
  }

  const tagMatch = raw.match(
    new RegExp(`<${SKILL_IMPROVEMENT_TAG}>\\s*([\\s\\S]*?)\\s*</${SKILL_IMPROVEMENT_TAG}>`, 'i'),
  );
  const payload = (tagMatch ? tagMatch[1] : raw).trim();
  const normalized = extractJsonFromTagBody(payload);
  let parsed: unknown;
  try {
    parsed = normalized === null ? JSON.parse(payload) : JSON.parse(normalized);
  } catch (err) {
    return { error: 'malformed', detail: `Invalid JSON: ${(err as Error).message}` };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { error: 'malformed', detail: 'Skill improvement payload must be a JSON object' };
  }

  const obj = parsed as Record<string, unknown>;
  if (typeof obj.name !== 'string' || !obj.name.trim()) {
    return { error: 'malformed', detail: 'Missing required string field: name' };
  }
  if (typeof obj.entry !== 'string' || !obj.entry.trim()) {
    return { error: 'malformed', detail: 'Missing required string field: entry' };
  }

  const name = obj.name.trim();
  if (name !== path.basename(name) || name.includes('\0')) {
    return { error: 'malformed', detail: 'Field "name" must be a skill id, not a path' };
  }

  const entry = normalizeEntry(obj.entry);
  if (!entry) return { error: 'malformed', detail: 'Field "entry" cannot be empty' };
  if (entry.length > MAX_ENTRY_CHARS) {
    return {
      error: 'malformed',
      detail: `Field "entry" must be <= ${MAX_ENTRY_CHARS} characters`,
    };
  }

  return { name, entry };
}

export function handleSkillImprovement(
  args: HandleSkillImprovementArgs,
): HandleSkillImprovementResult {
  const parsed = parseSkillImprovementBlock(args.rawBlock);
  if ('error' in parsed) {
    const markdown = `## Skill Improvement Error\nMalformed <${SKILL_IMPROVEMENT_TAG}> block: ${parsed.detail}`;
    return {
      ok: false,
      markdown,
      observation: `- Skill improvement block malformed: ${parsed.detail}`,
    };
  }

  if (!isSkillAllowed(parsed.name, args.allowedSkills)) {
    const markdown = `## Skill Improvement Error\nSkill \`${parsed.name}\` is not in this agent's allowed-skills list and cannot be updated.`;
    return {
      ok: false,
      markdown,
      observation: `- skill-improvement("${parsed.name}") blocked by allowed-skills.`,
    };
  }

  if (!loadedSkillIdsContain(args.loadedSkillIds, parsed.name)) {
    const markdown = `## Skill Improvement Error\nSkill \`${parsed.name}\` was not loaded in this session and cannot be updated.`;
    return {
      ok: false,
      markdown,
      observation: `- skill-improvement("${parsed.name}") blocked: skill was not loaded in this session.`,
    };
  }

  const loaded = loadSkillBody(parsed.name, args.paths);
  if (!loaded) {
    const markdown = `## Skill Improvement Error\nSkill \`${parsed.name}\` was not found in project/global/default skill directories.`;
    return {
      ok: false,
      markdown,
      observation: `- skill-improvement("${parsed.name}") failed: skill not found.`,
    };
  }

  if (loaded.source === 'default') {
    const markdown = `## Skill Improvement Error\nSkill \`${parsed.name}\` is a bundled default skill and cannot be updated. Create a project or global skill override before recording learned lessons.`;
    return {
      ok: false,
      markdown,
      observation: `- skill-improvement("${parsed.name}") blocked: default skills are read-only.`,
    };
  }

  const pendingStorePath = pendingSkillImprovementStorePath(
    loaded.skillDir,
    Boolean(loaded.skillTitle),
  );
  try {
    const record: SkillImprovementRecord = {
      id: randomUUID(),
      skillId: parsed.name,
      source: loaded.source,
      entry: parsed.entry,
      status: 'pending',
      createdAt: new Date().toISOString(),
      sessionId: args.provenance?.sessionId ?? null,
      agentId: args.provenance?.agentId ?? null,
      origin: 'agent',
    };
    writePendingSkillImprovement(pendingStorePath, record);
    const markdown = [
      '## Skill Improvement Pending Review',
      `Skill \`${parsed.name}\` (${loaded.source}) learning recorded in \`${pendingStorePath}\`.`,
      'It will not affect future skill instructions until reviewed and promoted.',
    ].join('\n');
    return {
      ok: true,
      markdown,
      observation: `- skill-improvement("${parsed.name}") recorded for pending review in ${loaded.source} skill.`,
      record,
    };
  } catch (err) {
    const detail = (err as Error).message;
    const markdown = `## Skill Improvement Error\nCould not update skill \`${parsed.name}\`: ${detail}`;
    return {
      ok: false,
      markdown,
      observation: `- skill-improvement("${parsed.name}") failed: ${detail}`,
    };
  }
}

export type RecordReflectorProposalResult =
  | { ok: true; record: SkillImprovementRecord }
  | { ok: false; code: 'skill_not_found' | 'default_readonly' | 'malformed' | 'io'; error: string };

/**
 * Queue a reflector proposal as a pending improvement of a project or global
 * skill. This only appends a `pending` record; nothing here or in the
 * reflector promotes it. Approval goes through {@link reviewSkillImprovement},
 * which requires a person for reflector records.
 */
export function recordReflectorProposal(args: {
  skillId: string;
  entry: string;
  sessionId: string;
  evidence: SkillImprovementEvidence;
  paths: SkillInvokePaths;
  now?: Date;
}): RecordReflectorProposalResult {
  const entry = normalizeEntry(args.entry);
  if (!entry || entry.length > MAX_ENTRY_CHARS) {
    return { ok: false, code: 'malformed', error: 'Lesson text is empty or too long.' };
  }
  const resolved = resolveWritableSkill(args.skillId, args.paths);
  if (!resolved.ok) return resolved;
  const record: SkillImprovementRecord = {
    id: randomUUID(),
    skillId: args.skillId,
    source: resolved.skill.source,
    entry,
    status: 'pending',
    createdAt: (args.now ?? new Date()).toISOString(),
    sessionId: args.sessionId,
    agentId: null,
    origin: 'reflector',
    evidence: args.evidence,
  };
  try {
    writePendingSkillImprovement(resolved.skill.pendingStorePath, record);
    return { ok: true, record };
  } catch (err) {
    return { ok: false, code: 'io', error: (err as Error).message };
  }
}

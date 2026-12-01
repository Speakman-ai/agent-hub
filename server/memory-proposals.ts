/**
 * Pending MEMORY.md changes awaiting a person's review.
 *
 * Reconcile after a session and the nightly wiki sync apply memory deltas
 * directly. A proposal from the reflector must not: it is derived from an
 * untrusted session trace and would reach every later session. So it is kept
 * here, beside the memory store and under the store's file lock, as one
 * add / update / retire delta with its evidence, until an Admin approves or
 * rejects it. Reconcile never reads this file, so it cannot consume or drop a
 * pending item.
 *
 * Approval applies the delta through {@link applyMemoryDeltas}, with its
 * usual guards. When the target entry changed since the proposal was made,
 * approval stops and returns the current text; the reviewer has to confirm
 * against that text before anything is applied.
 */
import path from 'path';
import { randomUUID } from 'crypto';
import { existsSync, readFileSync } from 'fs';
import { z } from 'zod';
import {
  MEMORY_ENTRIES_DIR,
  MEMORY_FILE,
  applyMemoryDeltas,
  isMemoryEntryId,
  memoryDeltasChanged,
  memoryStorePath,
  mutateMemory,
  previewMemoryEntries,
  readMemoryStore,
  sameMemoryText,
  type MemoryDelta,
  type MemoryEntry,
} from './memory-entries.js';
import { writeFileAtomicSync } from './file-lock.js';
import type { ReflectorTriggerKind } from './skill-improvement.js';

export const MEMORY_PROPOSALS_FILE = 'pending-memory-deltas.json';
/** Text cap for a proposed entry; shorter than a hand-written entry on purpose. */
export const MAX_MEMORY_PROPOSAL_CHARS = 600;
/** Reviewed records kept for audit; older ones are dropped when exceeded. */
const MAX_REVIEWED_PROPOSALS = 200;

const EntryIdSchema = z
  .string()
  .refine(isMemoryEntryId, 'expected an entry id like mem-1a2b3c4d') as z.ZodType<string>;
const ProposalTextSchema = z.string().trim().min(10).max(MAX_MEMORY_PROPOSAL_CHARS);

/** One proposed change. `confirm` is not offered: it changes nothing a reviewer needs to see. */
export const MemoryProposalDeltaSchema = z.discriminatedUnion('op', [
  z
    .object({
      op: z.literal('add'),
      text: ProposalTextSchema,
      section: z.string().trim().min(1).max(120).optional(),
    })
    .strict(),
  z.object({ op: z.literal('update'), id: EntryIdSchema, text: ProposalTextSchema }).strict(),
  z
    .object({
      op: z.literal('retire'),
      id: EntryIdSchema,
      reason: z.string().trim().min(1).max(500),
    })
    .strict(),
]);

export type MemoryProposalDelta = z.infer<typeof MemoryProposalDeltaSchema>;

export type MemoryProposalStatus = 'pending' | 'approved' | 'rejected';

export interface MemoryProposalEvidence {
  triggerKind: ReflectorTriggerKind;
  triggerRef: string | null;
  summary: string;
  fixRoundCount: number | null;
  injectedLessonIds: string[];
  injectedMemoryIds: string[];
  traceExcerpt: string;
  traceExcerptFound: boolean;
  enforceable: boolean;
  checkSuggestion: string | null;
  reflectorRunId: string;
}

export interface MemoryProposalRecord {
  id: string;
  delta: MemoryProposalDelta;
  status: MemoryProposalStatus;
  origin: 'reflector';
  createdAt: string;
  sessionId: string | null;
  /** Target entry text when the proposal was made (update / retire). */
  baseText: string | null;
  /** Entry ids the session was shown; update / retire may only name one of these. */
  shownIds: string[];
  evidence: MemoryProposalEvidence | null;
  reviewedAt?: string | null;
  rejectReason?: string | null;
  /** Entry the approval added, updated, retired or confirmed. */
  entryId?: string | null;
  /** Target text the reviewer approved against, when it differed from `baseText`. */
  approvedAgainstText?: string | null;
}

interface ProposalFile {
  proposals: MemoryProposalRecord[];
}

export function memoryProposalsPath(workspace: string): string {
  return path.join(workspace, MEMORY_ENTRIES_DIR, MEMORY_PROPOSALS_FILE);
}

export function readMemoryProposals(workspace: string): MemoryProposalRecord[] {
  const file = memoryProposalsPath(workspace);
  if (!existsSync(file)) return [];
  let parsed: Partial<ProposalFile>;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf-8')) as Partial<ProposalFile>;
  } catch (err) {
    throw new Error(`Unreadable memory proposals ${file}: ${(err as Error).message}`);
  }
  return Array.isArray(parsed.proposals)
    ? parsed.proposals.filter(
        (p): p is MemoryProposalRecord =>
          !!p &&
          typeof p.id === 'string' &&
          MemoryProposalDeltaSchema.safeParse((p as MemoryProposalRecord).delta).success,
      )
    : [];
}

function writeMemoryProposals(workspace: string, proposals: MemoryProposalRecord[]): void {
  const reviewed = proposals.filter((p) => p.status !== 'pending');
  const drop = new Set(
    reviewed
      .sort((a, b) => (a.reviewedAt ?? a.createdAt).localeCompare(b.reviewedAt ?? b.createdAt))
      .slice(0, Math.max(0, reviewed.length - MAX_REVIEWED_PROPOSALS))
      .map((p) => p.id),
  );
  const kept = proposals.filter((p) => !drop.has(p.id));
  writeFileAtomicSync(
    memoryProposalsPath(workspace),
    `${JSON.stringify({ proposals: kept }, null, 2)}\n`,
  );
}

function targetId(delta: MemoryProposalDelta): string | null {
  return delta.op === 'add' ? null : delta.id;
}

function deltaText(delta: MemoryProposalDelta): string | null {
  return delta.op === 'retire' ? null : delta.text;
}

// Recording

export type RecordMemoryProposalErrorCode =
  | 'malformed'
  | 'target_unknown'
  | 'target_not_shown'
  | 'no_change'
  | 'duplicate'
  | 'io';

export type RecordMemoryProposalResult =
  | { ok: true; record: MemoryProposalRecord }
  | { ok: false; code: RecordMemoryProposalErrorCode; error: string };

/**
 * Queue a proposed memory change as `pending`. Nothing here applies it or
 * writes MEMORY.md. Update and retire must name an active entry the session
 * was shown; an add whose text already is an active entry, or a proposal
 * identical to one already pending, is refused (identity is text equality
 * ignoring whitespace, nothing looser).
 */
export function recordMemoryProposal(args: {
  workspace: string;
  delta: unknown;
  sessionId: string | null;
  shownIds: readonly string[];
  evidence: MemoryProposalEvidence | null;
  now?: Date;
}): RecordMemoryProposalResult {
  const parsed = MemoryProposalDeltaSchema.safeParse(args.delta);
  if (!parsed.success) {
    return { ok: false, code: 'malformed', error: parsed.error.issues[0]?.message ?? 'invalid' };
  }
  const delta = parsed.data;
  const shown = new Set(args.shownIds);
  try {
    // shouldCommit false: the memory is only read (reconciled with hand edits
    // under the lock); the proposals file is the only write.
    return mutateMemory(
      args.workspace,
      (store): RecordMemoryProposalResult => {
        const active = store.entries.filter((e) => e.status === 'active');
        let baseText: string | null = null;
        const id = targetId(delta);
        if (id) {
          const target = active.find((e) => e.id === id);
          if (!target) {
            return { ok: false, code: 'target_unknown', error: `no active entry ${id}` };
          }
          if (!shown.has(id)) {
            return {
              ok: false,
              code: 'target_not_shown',
              error: `entry ${id} was not shown to the session`,
            };
          }
          baseText = target.text;
          if (delta.op === 'update' && sameMemoryText(target.text, delta.text)) {
            return { ok: false, code: 'no_change', error: `entry ${id} already says this` };
          }
        } else if (delta.op === 'add' && active.some((e) => sameMemoryText(e.text, delta.text))) {
          return { ok: false, code: 'no_change', error: 'an active entry already says this' };
        }

        const proposals = readMemoryProposals(args.workspace);
        const dup = proposals.find(
          (p) =>
            p.status === 'pending' &&
            p.delta.op === delta.op &&
            targetId(p.delta) === id &&
            sameMemoryText(deltaText(p.delta) ?? '', deltaText(delta) ?? ''),
        );
        if (dup) {
          return { ok: false, code: 'duplicate', error: `same change already pending (${dup.id})` };
        }
        const record: MemoryProposalRecord = {
          id: randomUUID(),
          delta,
          status: 'pending',
          origin: 'reflector',
          createdAt: (args.now ?? new Date()).toISOString(),
          sessionId: args.sessionId,
          baseText,
          shownIds: [...shown],
          evidence: args.evidence,
        };
        writeMemoryProposals(args.workspace, [...proposals, record]);
        return { ok: true, record };
      },
      { now: args.now, shouldCommit: () => false },
    );
  } catch (err) {
    return { ok: false, code: 'io', error: (err as Error).message };
  }
}

// Listing

export interface MemoryProposalView extends MemoryProposalRecord {
  /** The target entry as it is now (update / retire), or null when it is gone. */
  target: { id: string; text: string; status: MemoryEntry['status'] } | null;
  /**
   * Pending only: the target was edited, retired or removed since the
   * proposal was made. Approval then needs the reviewer to confirm against
   * `target.text`.
   */
  stale: boolean;
}

function currentEntries(workspace: string): MemoryEntry[] {
  const memoryPath = path.join(workspace, MEMORY_FILE);
  const raw = existsSync(memoryPath) ? readFileSync(memoryPath, 'utf-8') : '';
  return previewMemoryEntries(raw, readMemoryStore(memoryStorePath(workspace)));
}

/** Proposals (oldest first) with each target's current text. Read-only. */
export function listMemoryProposals(
  workspace: string,
  status: MemoryProposalStatus | 'all' = 'pending',
): MemoryProposalView[] {
  const proposals = readMemoryProposals(workspace).filter(
    (p) => status === 'all' || p.status === status,
  );
  if (!proposals.length) return [];
  const byId = new Map(currentEntries(workspace).map((e) => [e.id, e]));
  return proposals
    .map((p): MemoryProposalView => {
      const id = targetId(p.delta);
      const entry = id ? byId.get(id) : undefined;
      const target = entry ? { id: entry.id, text: entry.text, status: entry.status } : null;
      const stale =
        p.status === 'pending' &&
        id !== null &&
        (!entry || entry.status !== 'active' || entry.text !== p.baseText);
      return { ...p, target, stale };
    })
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

// Review

export type ReviewMemoryProposalErrorCode =
  | 'not_found'
  | 'already_reviewed'
  | 'requires_person'
  | 'target_gone'
  | 'target_not_shown'
  | 'stale'
  | 'refused'
  | 'io';

export type ReviewMemoryProposalResult =
  | { ok: true; record: MemoryProposalRecord }
  | {
      ok: false;
      code: ReviewMemoryProposalErrorCode;
      error: string;
      /** For `stale`: the target's text now, which the reviewer must see and confirm. */
      currentText?: string;
    };

/**
 * Approve or reject one pending proposal. Approving a reflector proposal
 * needs a verified sign-in (`reviewerIsPerson`). The target is checked again:
 * it must still be active and one of the entries the session was shown, and
 * its text must equal what the proposal was made against unless the reviewer
 * passes `confirmedTargetText` equal to the current text. The delta then goes
 * through {@link applyMemoryDeltas}; if the applier refuses or rejects it the
 * proposal stays pending and the reason is returned.
 */
export function reviewMemoryProposal(args: {
  workspace: string;
  proposalId: string;
  action: 'approve' | 'reject';
  reviewerIsPerson: boolean;
  reason?: string;
  confirmedTargetText?: string;
  maxRetireShare?: number;
  now?: Date;
}): ReviewMemoryProposalResult {
  const nowIso = (args.now ?? new Date()).toISOString();
  const pendingWrite: { proposals: MemoryProposalRecord[] | null } = { proposals: null };
  try {
    return mutateMemory(
      args.workspace,
      (store): ReviewMemoryProposalResult => {
        const proposals = readMemoryProposals(args.workspace);
        const idx = proposals.findIndex((p) => p.id === args.proposalId);
        if (idx === -1) {
          return { ok: false, code: 'not_found', error: `proposal ${args.proposalId} not found` };
        }
        const record = proposals[idx]!;
        if (record.status !== 'pending') {
          return {
            ok: false,
            code: 'already_reviewed',
            error: `proposal ${args.proposalId} was already ${record.status}`,
          };
        }

        if (args.action === 'reject') {
          const reviewed: MemoryProposalRecord = {
            ...record,
            status: 'rejected',
            reviewedAt: nowIso,
            rejectReason: args.reason?.trim() ? args.reason.trim().slice(0, 500) : null,
          };
          proposals[idx] = reviewed;
          // Memory is not touched on reject, so the proposals file is written here.
          writeMemoryProposals(args.workspace, proposals);
          return { ok: true, record: reviewed };
        }

        if (record.origin === 'reflector' && !args.reviewerIsPerson) {
          return {
            ok: false,
            code: 'requires_person',
            error:
              'Reflector proposals must be approved by a person signed in with a login. API keys, session keys and the no-login local mode cannot approve them; reject it or sign in.',
          };
        }

        const id = targetId(record.delta);
        let seenText: Map<string, string> | undefined;
        let approvedAgainstText: string | null = null;
        if (id) {
          const entry = store.entries.find((e) => e.id === id);
          if (!entry || entry.status !== 'active') {
            return {
              ok: false,
              code: 'target_gone',
              error: `entry ${id} is no longer active; reject this proposal`,
            };
          }
          if (!record.shownIds.includes(id)) {
            return {
              ok: false,
              code: 'target_not_shown',
              error: `entry ${id} was not shown to the session`,
            };
          }
          if (entry.text !== record.baseText) {
            if (args.confirmedTargetText !== entry.text) {
              return {
                ok: false,
                code: 'stale',
                error: `entry ${id} changed since this was proposed; review its current text and confirm or reject`,
                currentText: entry.text,
              };
            }
            approvedAgainstText = entry.text;
          }
          seenText = new Map([[id, entry.text]]);
        }

        const applied = applyMemoryDeltas(store, [record.delta as MemoryDelta], {
          now: args.now,
          source: 'reflector',
          sourceRef: record.sessionId,
          maxRetireShare: args.maxRetireShare,
          seenText,
        });
        if (applied.refused) {
          return { ok: false, code: 'refused', error: applied.refused };
        }
        if (applied.rejected.length || !memoryDeltasChanged(applied)) {
          return {
            ok: false,
            code: 'refused',
            error: applied.rejected[0]?.reason ?? 'the change was not applied',
          };
        }
        const entryId =
          applied.added[0] ?? applied.updated[0] ?? applied.retired[0] ?? applied.confirmed[0];
        const reviewed: MemoryProposalRecord = {
          ...record,
          status: 'approved',
          reviewedAt: nowIso,
          entryId: entryId ?? null,
          approvedAgainstText,
        };
        proposals[idx] = reviewed;
        pendingWrite.proposals = proposals;
        return { ok: true, record: reviewed };
      },
      {
        now: args.now,
        shouldCommit: (r) => r.ok && args.action === 'approve',
        // Marked approved only after MEMORY.md and the store are written. A
        // crash in between leaves it pending; approving again then finds the
        // add already present (confirmed) or the target changed (stale).
        afterCommit: () => {
          if (pendingWrite.proposals) writeMemoryProposals(args.workspace, pendingWrite.proposals);
        },
      },
    );
  } catch (err) {
    return { ok: false, code: 'io', error: (err as Error).message };
  }
}

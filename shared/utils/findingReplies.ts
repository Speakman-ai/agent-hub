/**
 * Replies and disputes people leave on Finalize reviewer findings, as the web
 * review panel and the mobile review card show them. The Hub reports each
 * with an outcome once a review pass has weighed it.
 */

export const FINDING_REPLY_OUTCOMES = [
  'pending',
  'sent',
  'withdrawn',
  'upheld',
  'not_sent',
] as const;
export type FindingReplyOutcome = (typeof FINDING_REPLY_OUTCOMES)[number];
export type FindingReplyKind = 'reply' | 'dispute';
export type FindingReplyTone = 'neutral' | 'waiting' | 'good' | 'bad' | 'muted';

export interface FindingReplyView {
  id: string;
  kind: FindingReplyKind;
  body: string;
  author: string;
  createdAt: number;
  /** Null when the Hub did not report one. */
  outcome: FindingReplyOutcome | null;
}

/** Valid replies from a response, oldest first; anything malformed is dropped. */
export function normalizeFindingReplies(raw: unknown): FindingReplyView[] {
  if (!Array.isArray(raw)) return [];
  const out: FindingReplyView[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    if (typeof r.id !== 'string' || typeof r.body !== 'string') continue;
    if (r.kind !== 'reply' && r.kind !== 'dispute') continue;
    const outcome = (FINDING_REPLY_OUTCOMES as readonly string[]).includes(r.outcome as string)
      ? (r.outcome as FindingReplyOutcome)
      : null;
    out.push({
      id: r.id,
      kind: r.kind,
      body: r.body,
      author: typeof r.author === 'string' && r.author ? r.author : 'Someone',
      createdAt: typeof r.createdAt === 'number' ? r.createdAt : 0,
      outcome,
    });
  }
  return out.sort((a, b) => a.createdAt - b.createdAt);
}

const OUTCOME_TEXT: Record<FindingReplyOutcome, Record<FindingReplyKind, string>> = {
  pending: {
    dispute: 'Waiting for the next review pass',
    reply: 'Waiting for the next review pass',
  },
  sent: { dispute: 'Sent to the reviewer', reply: 'Shown to the reviewer' },
  withdrawn: { dispute: 'Reviewer withdrew the finding', reply: 'Shown to the reviewer' },
  upheld: { dispute: 'Reviewer upheld the finding', reply: 'Shown to the reviewer' },
  not_sent: { dispute: 'Not sent, the finding was settled', reply: 'Not sent' },
};

const OUTCOME_TONE: Record<FindingReplyOutcome, FindingReplyTone> = {
  pending: 'waiting',
  sent: 'neutral',
  withdrawn: 'good',
  upheld: 'bad',
  not_sent: 'muted',
};

/** Kind and outcome as one badge, e.g. `Dispute` + `Reviewer upheld the finding`. */
export function findingReplyBadge(reply: Pick<FindingReplyView, 'kind' | 'outcome'>): {
  kind: string;
  outcome: string | null;
  tone: FindingReplyTone;
} {
  const kind = reply.kind === 'dispute' ? 'Dispute' : 'Reply';
  if (!reply.outcome) return { kind, outcome: null, tone: 'neutral' };
  return {
    kind,
    outcome: OUTCOME_TEXT[reply.outcome][reply.kind],
    tone: OUTCOME_TONE[reply.outcome],
  };
}

/** Short local time for a reply, e.g. `Dec 4, 10:06`. */
export function formatReplyTime(createdAt: number): string {
  if (!createdAt) return '';
  const d = new Date(createdAt);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

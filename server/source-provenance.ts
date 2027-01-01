/**
 * The shared capture-provenance shape (spec
 * CAPTURE-PROVENANCE).
 *
 * Personal todos (`user_todos`) and kanban cards (`kanban_cards`) both carry the
 * same provenance triple `{ source_type, source_id, source_meta }` so a
 * dashboard capture can be traced back to the Gmail message / Calendar event it
 * came from, and a promoted card can point back at the todo it came from. This
 * module is the single source of truth for the enum values and the meta
 * (de)serialization so the two surfaces never drift.
 *
 *   - `source_type`:
 *       - `manual`   hand-created, no external origin
 *       - `email`    captured from a Gmail message
 *       - `calendar` captured from a Calendar event
 *       - `chat`     captured from a Google Chat or Slack message (`source_meta.kind`)
 *       - `hub_chat` (cards only) captured from an Agent Hub chat message
 *       - `todo`     (cards only) promoted from a personal todo
 *       - `log_issue` (cards only) created from a grouped application error
 *       - `finalize_review` (cards only) filed by Finalize for review findings a
 *         run waived; `source_id` is the run id
 *       - `deploy_health` (cards only) filed when a deploy failed its health
 *         check; `source_id` is `<environment>:<from>..<to>`, the release range
 *       - `signal` (cards only) filed by the Hub from a production signal;
 *         `source_id` is the id in the source that `source_meta.source` names
 *       - `security_finding` (cards only) filed for one critical or high finding of a
 *         self-running project; `source_id` is the id of the finding
 *       - `outreach_check` (cards only) filed when the live site of a self-running project
 *         lacks something of the outreach baseline; `source_id` is the deployment it was
 *         first seen after
 *       - `billing_check` (cards only) filed when a self-running project's app fails the
 *         check of its pricing page after a deploy, or of its checkout in a test
 *         environment; `source_id` is the deployment or environment
 *       - `scheduled_check` (cards only) filed when a check of
 *         `.agent-hub/scheduled-checks.yaml` failed; `source_id` is its name
 *       - `payment_rate` (cards only) filed when the dispute or refund rate of a self-running
 *         project went above its level; `source_id` is `dispute_rate` or `refund_rate`
 *     A todo can never originate from another todo, so the todo surface uses the
 *     narrower `TODO_SOURCE_TYPES`; cards additionally allow `todo`.
 *   - `source_id`: opaque id of the origin (Gmail message id, Calendar event id,
 *     todo id). Nullable.
 *   - `source_meta`: JSON object preserving a deep link back to the origin so a
 *     dashboard can reopen it. Stored as a TEXT JSON blob on the row; exposed as
 *     a parsed object on the API.
 */

/** Provenance sources a kanban card may carry. Superset of the todo sources. */
export const CARD_SOURCE_TYPES = [
  'manual',
  'email',
  'calendar',
  'chat',
  'hub_chat',
  'todo',
  'log_issue',
  'finalize_review',
  'deploy_health',
  'signal',
  'security_finding',
  'outreach_check',
  'billing_check',
  'scheduled_check',
  'payment_rate',
] as const;
export type CardSourceType = (typeof CARD_SOURCE_TYPES)[number];

/** Provenance sources a personal todo may carry (never `todo`). */
export const TODO_SOURCE_TYPES = ['manual', 'email', 'calendar', 'chat'] as const;
export type TodoSourceType = (typeof TODO_SOURCE_TYPES)[number];

/** The capture-provenance triple in its parsed (API) form. */
export interface SourceRef<T extends string = CardSourceType> {
  sourceType: T;
  sourceId: string | null;
  sourceMeta: Record<string, unknown> | null;
}

/**
 * Parse a stored `source_meta` JSON blob into a plain object. Returns null for
 * null/absent input, malformed JSON, or any non-object JSON (arrays, scalars) —
 * the deep-link meta is always a keyed object.
 */
export function parseSourceMeta(json: string | null | undefined): Record<string, unknown> | null {
  if (json == null) return null;
  try {
    const parsed = JSON.parse(json);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** Serialize a `source_meta` object to the stored JSON blob, or null. */
export function serializeSourceMeta(
  meta: Record<string, unknown> | null | undefined,
): string | null {
  return meta != null ? JSON.stringify(meta) : null;
}

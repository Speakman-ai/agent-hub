/** Rows of `billing-events-schema.ts`, in the database of the current organization. */
import { getDb } from '../db.js';
import { DEFAULT_RATE_LEVELS, type BillingRateKind } from '../../shared/utils/billingEvents.js';
import { BILLING_EVENT_TABLES } from './billing-events-schema.js';

export const isDisputeNoted = (projectId: string, disputeId: string): boolean =>
  !!getDb()
    .prepare('SELECT 1 FROM billing_disputes_noted WHERE project_id = ? AND dispute_id = ?')
    .get(projectId, disputeId);

export const noteDispute = (projectId: string, disputeId: string): void =>
  void getDb()
    .prepare('INSERT OR IGNORE INTO billing_disputes_noted (project_id, dispute_id) VALUES (?, ?)')
    .run(projectId, disputeId);

export interface RateSignal {
  accountId: string;
  since: number;
  cardId: string | null;
}

export function getRateSignal(projectId: string, kind: BillingRateKind): RateSignal | null {
  const r = getDb()
    .prepare(
      'SELECT account_id AS accountId, since, card_id AS cardId FROM billing_rate_signals WHERE project_id = ? AND kind = ?',
    )
    .get(projectId, kind) as RateSignal | undefined;
  return r ?? null;
}

export const saveRateSignal = (projectId: string, kind: BillingRateKind, s: RateSignal): void =>
  void getDb()
    .prepare(
      `INSERT OR REPLACE INTO billing_rate_signals (project_id, kind, account_id, since, card_id)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(projectId, kind, s.accountId, s.since, s.cardId);

export const endRateSignal = (projectId: string, kind: BillingRateKind): void =>
  void getDb()
    .prepare('DELETE FROM billing_rate_signals WHERE project_id = ? AND kind = ?')
    .run(projectId, kind);

export function rateLevels(projectId: string): Record<BillingRateKind, number> {
  const rows = getDb()
    .prepare('SELECT kind, percent FROM billing_rate_levels WHERE project_id = ?')
    .all(projectId) as Array<{ kind: BillingRateKind; percent: number }>;
  return { ...DEFAULT_RATE_LEVELS, ...Object.fromEntries(rows.map((r) => [r.kind, r.percent])) };
}

export function saveRateLevels(projectId: string, levels: Record<BillingRateKind, number>): void {
  const save = getDb().prepare(
    'INSERT OR REPLACE INTO billing_rate_levels (project_id, kind, percent) VALUES (?, ?, ?)',
  );
  getDb().transaction(() => {
    for (const [kind, percent] of Object.entries(levels)) save.run(projectId, kind, percent);
  })();
}

/** The project is deleted. */
export function deleteBillingEventRows(projectId: string): void {
  for (const table of BILLING_EVENT_TABLES) {
    getDb().prepare(`DELETE FROM ${table} WHERE project_id = ?`).run(projectId);
  }
}

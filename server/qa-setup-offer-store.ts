/**
 * Which projects are still to be offered "Set up QA" (`qa_setup_offers`). Only
 * a project that was just added gets a row, and the row is deleted for good once
 * the offer was taken or dismissed, so no row means no offer. The rules are in
 * `qa-setup-offer.ts`.
 */
import type Database from 'better-sqlite3';
import { getDb } from './db.js';
import type { QaSetupOfferRow } from './qa-setup-schema.js';
import type { RouteDeps } from './types.js';
import { QA_SETUP_EVENT_ACTION } from '../shared/utils/qaSetup.js';

export function readQaSetupOfferRow(
  projectId: string,
  db: Database.Database = getDb(),
): QaSetupOfferRow | null {
  return (
    (db.prepare('SELECT * FROM qa_setup_offers WHERE project_id = ?').get(projectId) as
      | QaSetupOfferRow
      | undefined) ?? null
  );
}

/**
 * Remember that a project was just added. `added`: its files decide when a
 * person first looks. `waiting_for_app`: there is no app in it yet. Never
 * throws, because the project exists already.
 */
export function trackQaSetupOffer(
  projectId: string,
  status: Extract<QaSetupOfferRow['status'], 'added' | 'waiting_for_app'>,
): void {
  try {
    getDb()
      .prepare(
        `INSERT OR REPLACE INTO qa_setup_offers (project_id, status, created_at) VALUES (?, ?, ?)`,
      )
      .run(projectId, status, Date.now());
  } catch (err) {
    console.warn(`[qa-setup] project=${projectId}: QA setup will not be offered:`, err);
  }
}

export function tellQaSetupOfferChanged(
  deps: Pick<RouteDeps, 'broadcast'>,
  projectId: string,
): void {
  deps.broadcast({ type: 'qa_update', projectId, action: QA_SETUP_EVENT_ACTION });
}

/** The offer was taken, dismissed, or has no point any more. It never comes back. */
export function endQaSetupOffer(deps: Pick<RouteDeps, 'broadcast'>, projectId: string): void {
  const ended = getDb()
    .prepare('DELETE FROM qa_setup_offers WHERE project_id = ?')
    .run(projectId).changes;
  if (ended) tellQaSetupOfferChanged(deps, projectId);
}

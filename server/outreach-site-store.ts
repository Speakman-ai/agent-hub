/** The last check of each live site for the outreach baseline. One row per project. */
import type Database from 'better-sqlite3';

export const OUTREACH_ITEM_IDS = [
  'landing_page',
  'page_descriptions',
  'sitemap_robots',
  'made_with_link',
  'invite_flow',
] as const;
export type OutreachItemId = (typeof OUTREACH_ITEM_IDS)[number];

export interface SiteFault {
  item: OutreachItemId;
  /** Stable: the same problem has the same code at every deploy. */
  code: string;
  /** `missing`: it is not there. `failing`: it is there and does not do its job. */
  state: 'missing' | 'failing';
  /** A full sentence. It names addresses of the site and never quotes a page. */
  text: string;
  /** Nothing on the site is wrong: the app does not claim to have it. Files no card. */
  notClaimed?: true;
}

export interface Undecided {
  /** To follow "could not tell:". */
  reason: string;
  /** Codes of the faults it could not look for. All of the item's when left out. */
  codes?: string[];
}

export interface SiteCheckResult {
  faults: SiteFault[];
  /** What could not be judged. An item with neither this nor a fault was seen to be there. */
  unknown: Partial<Record<OutreachItemId, Undecided>>;
}

/**
 * What is wrong now: what the check found, and what an earlier one found that this one could
 * not look at again. Only a check that looked takes a fault back.
 */
export function unresolvedFaults(
  before: readonly SiteFault[],
  { faults, unknown }: SiteCheckResult,
): SiteFault[] {
  const open = before.filter((old) => {
    if (faults.some((f) => f.code === old.code)) return false;
    // It was there and broken. That the app no longer names it repairs nothing.
    if (!old.notClaimed && faults.some((f) => f.item === old.item && f.notClaimed)) return true;
    const undecided = unknown[old.item];
    return !!undecided && (undecided.codes?.includes(old.code) ?? true);
  });
  return [...faults, ...open];
}

export interface SiteCheckRecord extends SiteCheckResult {
  deploymentId: string;
  /** Epoch ms. */
  checkedAt: number;
  /** The card that stands for the faults. Kept when a person cancels or deletes the card. */
  cardId: string | null;
  /** The codes that card was last told of. */
  cardFaults: string | null;
  /** Its description as the Hub wrote it, to see whether somebody changed it. */
  cardBody: string | null;
}

export function readSiteCheck(db: Database.Database, projectId: string): SiteCheckRecord | null {
  const row = db
    .prepare('SELECT * FROM outreach_site_checks WHERE project_id = ?')
    .get(projectId) as
    | {
        deployment_id: string;
        checked_at: number;
        faults: string;
        unknown: string;
        card_id: string | null;
        card_faults: string | null;
        card_body: string | null;
      }
    | undefined;
  return row
    ? {
        ...{ deploymentId: row.deployment_id, checkedAt: row.checked_at },
        faults: JSON.parse(row.faults) as SiteFault[],
        unknown: JSON.parse(row.unknown) as SiteCheckResult['unknown'],
        ...{ cardId: row.card_id, cardFaults: row.card_faults, cardBody: row.card_body },
      }
    : null;
}

export function saveSiteCheck(
  db: Database.Database,
  projectId: string,
  record: SiteCheckRecord,
): void {
  db.prepare(
    `INSERT OR REPLACE INTO outreach_site_checks
       (project_id, deployment_id, checked_at, faults, unknown, card_id, card_faults, card_body)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    ...[projectId, record.deploymentId, record.checkedAt],
    ...[JSON.stringify(record.faults), JSON.stringify(record.unknown)],
    ...[record.cardId, record.cardFaults, record.cardBody],
  );
}

export function deleteSiteCheck(db: Database.Database, projectId: string): void {
  db.prepare('DELETE FROM outreach_site_checks WHERE project_id = ?').run(projectId);
}

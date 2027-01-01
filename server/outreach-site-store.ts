/** The last check of each live site for the outreach baseline. One row per project. */
import type Database from 'better-sqlite3';
import {
  faultsNow,
  faultsSeen,
  undecidedNow,
  type SiteCheckRecord as RecordOf,
  type SiteFault as FaultOf,
  type SiteResult,
} from './site-check-results.js';

export const OUTREACH_ITEM_IDS = [
  'landing_page',
  'page_descriptions',
  'sitemap_robots',
  'made_with_link',
  'invite_flow',
] as const;
export type OutreachItemId = (typeof OUTREACH_ITEM_IDS)[number];

/** Every single thing the check looks for, and the item it belongs to. The ids are stored. */
export const SITE_CHECKS = {
  'landing-needs-sign-in': 'landing_page',
  'landing-missing': 'landing_page',
  'title-missing': 'page_descriptions',
  'description-missing': 'page_descriptions',
  'landing-noindex': 'sitemap_robots',
  'robots-missing': 'sitemap_robots',
  'robots-blocks-landing': 'sitemap_robots',
  'sitemap-missing': 'sitemap_robots',
  'sitemap-without-landing': 'sitemap_robots',
  'made-with-link-not-claimed': 'made_with_link',
  'made-with-page-closed': 'made_with_link',
  'made-with-link-missing': 'made_with_link',
  'invite-not-claimed': 'invite_flow',
  'invite-page-missing': 'invite_flow',
} as const satisfies Record<string, OutreachItemId>;
export type SiteCheckCode = keyof typeof SITE_CHECKS;
export const SITE_CHECK_CODES = Object.keys(SITE_CHECKS) as SiteCheckCode[];

export type SiteCheckResult = SiteResult<SiteCheckCode>;
export type SiteFault = FaultOf<OutreachItemId>;
export type SiteCheckRecord = RecordOf<OutreachItemId>;

export const decidedFaults = (result: SiteCheckResult): SiteFault[] =>
  faultsSeen(SITE_CHECKS, result);
export const unresolvedFaults = (
  before: readonly SiteFault[],
  result: SiteCheckResult,
): SiteFault[] => faultsNow(SITE_CHECKS, before, result);
export const undecidedItems = (
  before: Pick<SiteCheckRecord, 'deploymentId' | 'unknown'> | null,
  result: SiteCheckResult,
  deploymentId: string,
): SiteCheckRecord['unknown'] => undecidedNow(SITE_CHECKS, before, result, deploymentId);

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
        unknown: JSON.parse(row.unknown) as SiteCheckRecord['unknown'],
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

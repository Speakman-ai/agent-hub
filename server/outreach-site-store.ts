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

/**
 * What one check says. `ok` and `fault` were seen on the site. `undecided` says nothing of
 * it: what was known before stays, no card is opened and none is closed.
 */
export type SiteVerdict =
  | { is: 'ok' }
  | {
      is: 'fault';
      /** `missing`: it is not there. `failing`: it is there and does not do its job. */
      state: 'missing' | 'failing';
      /** A full sentence. It names addresses of the site and never quotes a page. */
      text: string;
      /** Nothing on the site is wrong: the app does not claim to have it. Files no card. */
      notClaimed?: true;
    }
  | {
      is: 'undecided';
      /** To follow "could not tell:". */
      reason: string;
      /** The site gave no answer this time, so the same version is asked again. */
      retry?: true;
      /** The plan does not want it, so an earlier fault is of no interest either. */
      leftOut?: true;
    };

/** One verdict per check, so none can be forgotten. */
export type SiteCheckResult = Record<SiteCheckCode, SiteVerdict>;

export interface SiteFault extends Omit<Extract<SiteVerdict, { is: 'fault' }>, 'is'> {
  item: OutreachItemId;
  /** Stable: the same problem has the same code at every deploy. */
  code: string;
}

export interface Undecided {
  reason: string;
  retry?: true;
  /** Deploys in a row after which it stayed undecided. */
  deploys?: number;
}

/** What the check itself saw to be wrong. */
export const decidedFaults = (result: SiteCheckResult): SiteFault[] =>
  SITE_CHECK_CODES.flatMap((code) => {
    const verdict = result[code];
    if (verdict.is !== 'fault') return [];
    const { is: _, ...fault } = verdict;
    return [{ item: SITE_CHECKS[code], code, ...fault }];
  });

/** What is wrong now: what was seen, and every earlier fault this check could not decide. */
export function unresolvedFaults(
  before: readonly SiteFault[],
  result: SiteCheckResult,
): SiteFault[] {
  const open = before.filter(({ code }) => {
    const verdict = (result as Partial<Record<string, SiteVerdict>>)[code];
    return verdict?.is === 'undecided' && !verdict.leftOut;
  });
  return [...decidedFaults(result), ...open];
}

/** The items of which something could not be decided, and for how many deploys by now. */
export function undecidedItems(
  before: Pick<SiteCheckRecord, 'deploymentId' | 'unknown'> | null,
  result: SiteCheckResult,
  deploymentId: string,
): SiteCheckRecord['unknown'] {
  const unknown: SiteCheckRecord['unknown'] = {};
  const notClaimed = new Set(
    decidedFaults(result).flatMap((fault) => (fault.notClaimed ? [fault.item] : [])),
  );
  for (const item of OUTREACH_ITEM_IDS) {
    // Without a page to look at, that the app names none is all there is to say.
    if (notClaimed.has(item)) continue;
    const open = SITE_CHECK_CODES.filter((code) => SITE_CHECKS[code] === item).flatMap((code) => {
      const verdict = result[code];
      return verdict.is === 'undecided' ? [verdict] : [];
    });
    const wanted = open.filter((verdict) => !verdict.leftOut);
    // Part of an item can be left out with another one. The rest was looked at.
    const allLeftOut =
      wanted.length === 0 &&
      open.length === Object.values(SITE_CHECKS).filter((of) => of === item).length;
    if (allLeftOut) unknown[item] = { reason: open[0]!.reason };
    if (wanted.length === 0) continue;
    const earlier = before?.unknown[item];
    const again = before?.deploymentId === deploymentId;
    unknown[item] = {
      reason: [...new Set(wanted.map((verdict) => verdict.reason))].join(' '),
      deploys: earlier ? (earlier.deploys ?? 0) + (again ? 0 : 1) || 1 : 1,
      ...(wanted.some((verdict) => verdict.retry) && { retry: true as const }),
    };
  }
  return unknown;
}

export interface SiteCheckRecord {
  /** What is wrong as far as is known, also from earlier checks. */
  faults: SiteFault[];
  /** What the last check could not decide. An item with neither was seen to be there. */
  unknown: Partial<Record<OutreachItemId, Undecided>>;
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

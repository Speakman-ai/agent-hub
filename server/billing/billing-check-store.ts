/** The last look of each kind at the billing of a self-running project's app. */
import type Database from 'better-sqlite3';
import type { SiteCheckRecord, SiteFault, SiteResult } from '../site-check-results.js';

/** As tickets and setup rows name them. The ids are stored. */
export const BILLING_ITEM_IDS = [
  'pricing_page',
  'stripe_checkout',
  'customer_portal',
  'stripe_webhook',
  'paywall',
] as const;
export type BillingItemId = (typeof BILLING_ITEM_IDS)[number];

/** `live`: the site, which holds live keys, so only its pages. `sandbox`: a test environment. */
export const BILLING_CHECK_KINDS = ['live', 'sandbox'] as const;
export type BillingCheckKind = (typeof BILLING_CHECK_KINDS)[number];

/**
 * Everything the two look for, by kind, and the item it belongs to. The codes are stored.
 * No check covers the customer portal: it opens only for somebody who has paid.
 */
export const BILLING_CHECKS = {
  live: {
    'pricing-missing': 'pricing_page',
    'pricing-needs-sign-in': 'pricing_page',
    'pricing-without-plans': 'pricing_page',
  },
  sandbox: {
    'checkout-not-started': 'stripe_checkout',
    'checkout-not-hosted': 'stripe_checkout',
    'webhook-missing': 'stripe_webhook',
    'webhook-unverified': 'stripe_webhook',
    'event-does-not-unlock': 'stripe_webhook',
    'paywall-silent': 'paywall',
    'paywall-open': 'paywall',
    // An observed failure to unlock belongs to both storage and reading; neither is proven.
    'paywall-not-seen-open': 'paywall',
  },
} as const satisfies Record<BillingCheckKind, Record<string, BillingItemId>>;

export type LiveCheckCode = keyof (typeof BILLING_CHECKS)['live'];
export type SandboxCheckCode = keyof (typeof BILLING_CHECKS)['sandbox'];
export type LiveResult = SiteResult<LiveCheckCode>;
export type SandboxResult = SiteResult<SandboxCheckCode>;

/** Which check looks for an item. */
export const checkKindOf = (item: BillingItemId): BillingCheckKind | null =>
  BILLING_CHECK_KINDS.find((kind) =>
    (Object.values(BILLING_CHECKS[kind]) as string[]).includes(item),
  ) ?? null;

export interface BillingCheckRecord extends SiteCheckRecord<BillingItemId> {
  /** Retained faults keep repairs open; only observed faults describe the last check. */
  faults: Array<SiteFault<BillingItemId> & { observed?: boolean }>;
  /** What was looked at, for people, such as a short commit. */
  version: string;
  /** When that version was made, in epoch ms. */
  versionAt: number;
}

/** Older records cannot date a fault of an undecided item, so leave that item unknown. */
export const observedBillingFaults = (check: BillingCheckRecord): BillingCheckRecord['faults'] =>
  check.faults.filter((fault) => fault.observed ?? !check.unknown[fault.item]);

export function readBillingCheck(
  db: Database.Database,
  projectId: string,
  kind: BillingCheckKind,
): BillingCheckRecord | null {
  const row = db
    .prepare('SELECT * FROM billing_site_checks WHERE project_id = ? AND kind = ?')
    .get(projectId, kind) as
    | {
        deployment_id: string;
        version: string;
        version_at: number;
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
        ...{ version: row.version, versionAt: row.version_at },
        faults: JSON.parse(row.faults) as BillingCheckRecord['faults'],
        unknown: JSON.parse(row.unknown) as BillingCheckRecord['unknown'],
        ...{ cardId: row.card_id, cardFaults: row.card_faults, cardBody: row.card_body },
      }
    : null;
}

export function saveBillingCheck(
  db: Database.Database,
  projectId: string,
  kind: BillingCheckKind,
  r: BillingCheckRecord,
): void {
  db.prepare(
    `INSERT OR REPLACE INTO billing_site_checks
       (project_id, kind, deployment_id, version, version_at, checked_at, faults, unknown,
        card_id, card_faults, card_body)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    ...[projectId, kind, r.deploymentId, r.version, r.versionAt, r.checkedAt],
    ...[JSON.stringify(r.faults), JSON.stringify(r.unknown)],
    ...[r.cardId, r.cardFaults, r.cardBody],
  );
}

export function deleteBillingChecks(db: Database.Database, projectId: string): void {
  db.prepare('DELETE FROM billing_site_checks WHERE project_id = ?').run(projectId);
}

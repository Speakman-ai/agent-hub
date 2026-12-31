/**
 * What the shared production machines and the shared database service cost each
 * app, per UTC day. Every figure is an estimate.
 *
 * The whole cost of a day goes to the apps that were there that day, so the
 * figures of all apps add up to it. Machines are split by reserved size times
 * reserved hours: a place is occupied from its reservation until its release,
 * also while the app in it is stopped or starting. The database service is split
 * by storage times the hours a database existed. Its storage is the size last
 * measured, for earlier days too. A day without apps is the Hub operator's cost
 * and belongs to no project.
 *
 * The cost of a day is what AWS reported once that has stopped growing
 * (`infra/production-cost-store.ts`), and until then the hours at an hourly rate.
 * That rate comes from the latest days AWS reported, or else from the Hub's settings.
 * A figure AWS still calls estimated is used too, with a basis of its own, because
 * it must not end a stop at the monthly total cap (`total-cap-stop.ts`).
 *
 * A bill of zero makes the day free. A negative one, from credits or a
 * refund, is split by the same shares, so an app's day, and its month, can be below
 * zero and the figures still add up to the bill. On a day without apps it is the
 * operator's, like any cost of such a day.
 *
 * Nothing here calls AWS.
 */
import config from './config.js';
import {
  productionCostFigures,
  type ProductionCostFigure,
  type ProductionCostPart,
} from './infra/production-cost-store.js';
import { listProductionDatabaseUsage } from './preview/production-database.js';
import { listProductionReservations } from './preview/production-host-pool.js';
import { listProductionPlacements } from './preview/production-placements.js';
import type { CostBasis, CostPartInfo } from '../shared/utils/projectCosts.js';

export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;
/** How far back a day AWS reported still says what an hour costs now. */
const RATE_DAYS = 14;
/** What PostgreSQL uses for an empty database, and so what one not measured yet counts as. */
const EMPTY_DATABASE_BYTES = 8 * 1024 ** 2;

/** Whose costs. `since`: a project id can be used again, and starts from zero then. */
export interface CostOwner {
  orgId: string;
  projectId: string;
  since: number;
}

export interface ProductionPartCost {
  /** `share` of `poolUsd`. */
  usd: number;
  /** Null when the app used nothing that day. */
  basis: CostBasis | null;
  /** 0 to 1, of what all apps used. */
  share: number;
  /** What the day cost all apps: AWS's figure when `basis` is `aws_bill` or `aws_estimate`, else `rateUsd`. */
  poolUsd: number;
  /** What it costs them by the hourly rate, also on a day AWS reported. */
  rateUsd: number;
}

export type ProductionCostDay = { day: string } & Record<ProductionCostPart, ProductionPartCost>;

interface Rate {
  usdPerHour: number;
  basis: CostPartInfo['rateBasis'];
}

export const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const startOfDay = (ms: number): number => Date.parse(utcDay(ms));

/** What one app used in a window, and how many hours of machine or service that took. */
interface Usage {
  /** 0 to 1. */
  share: number;
  billableHours: number;
}

/** Hours at least one of the spans was open. */
function hoursCovered(spans: Array<[from: number, to: number]>): number {
  let covered = 0;
  let end = -Infinity;
  for (const [from, to] of spans.sort((a, b) => a[0] - b[0])) {
    covered += Math.max(0, to - Math.max(from, end));
    end = Math.max(end, to);
  }
  return covered / HOUR_MS;
}

function shareOf<T extends { orgId: string; projectId: string }>(
  rows: readonly T[],
  owner: CostOwner | null,
  weight: (row: T) => number,
  startedAt: (row: T) => number,
): number {
  const all = rows.reduce((sum, row) => sum + weight(row), 0);
  if (!owner || all <= 0) return 0;
  const own = rows.filter(
    (r) =>
      r.orgId === owner.orgId && r.projectId === owner.projectId && startedAt(r) >= owner.since,
  );
  return own.reduce((sum, row) => sum + weight(row), 0) / all;
}

function hostingUsage(owner: CostOwner | null, from: number, to: number, now: number): Usage {
  const rows = listProductionReservations(from, to, now);
  const hosts = new Map<string, Array<[number, number]>>();
  for (const p of listProductionPlacements(from, to, now)) {
    const spans = hosts.get(p.hostId) ?? [];
    hosts.set(p.hostId, spans);
    spans.push([p.from, p.to]);
  }
  return {
    // Sizes grow in CPU, memory and disk alike, so any of the three gives this share.
    share: shareOf(
      rows,
      owner,
      (r) => r.cpus * r.hours,
      (r) => r.reservedAt,
    ),
    billableHours: [...hosts.values()].reduce((sum, spans) => sum + hoursCovered(spans), 0),
  };
}

function databaseUsage(owner: CostOwner | null, from: number, to: number, now: number): Usage {
  const rows = listProductionDatabaseUsage(from, to, now);
  return {
    share: shareOf(
      rows,
      owner,
      (r) => Math.max(r.storedBytes ?? 0, EMPTY_DATABASE_BYTES) * r.hours,
      (r) => r.createdAt,
    ),
    // The service runs all day, whenever the first database in it was made.
    billableHours: rows.length ? (Math.min(to, now) - from) / HOUR_MS : 0,
  };
}

const USAGE = { hosting: hostingUsage, database: databaseUsage };
const PARTS = ['hosting', 'database'] as const;

function rateFor(
  part: ProductionCostPart,
  figures: readonly ProductionCostFigure[],
  now: number,
): Rate {
  let usd = 0;
  let hours = 0;
  for (const row of figures) {
    if (row.part !== part || Date.parse(row.day) < now - RATE_DAYS * DAY_MS) continue;
    // A day that credits paid for does not say what an hour costs once they run out.
    if (row.amountUsd <= 0) continue;
    const from = Date.parse(row.day);
    const { billableHours } = USAGE[part](null, from, from + DAY_MS, now);
    if (billableHours <= 0) continue;
    usd += row.amountUsd;
    hours += billableHours;
  }
  if (hours > 0) return { usdPerHour: usd / hours, basis: 'recent_aws_rate' };
  return {
    usdPerHour:
      part === 'hosting' ? config.productionHostUsdPerHour : config.productionDatabaseUsdPerHour,
    basis: 'configured_rate',
  };
}

function rates(now: number): Record<ProductionCostPart, Rate> {
  const figures = productionCostFigures(
    config.productionCostProjectId,
    utcDay(now - RATE_DAYS * DAY_MS),
    utcDay(now),
  );
  return { hosting: rateFor('hosting', figures, now), database: rateFor('database', figures, now) };
}

/** One entry per UTC day from the day of `from` until `to` or now. */
export function productionCostDays(
  owner: CostOwner,
  from: number,
  to: number,
  now = Date.now(),
): ProductionCostDay[] {
  const end = Math.min(to, now);
  const reported = new Map(
    productionCostFigures(config.productionCostProjectId, utcDay(from), utcDay(end)).map((r) => [
      `${r.day} ${r.part}`,
      r,
    ]),
  );
  const rate = rates(now);
  const days: ProductionCostDay[] = [];
  for (let start = startOfDay(from); start < end; start += DAY_MS) {
    const day = utcDay(start);
    const cost = (part: ProductionCostPart): ProductionPartCost => {
      const { share, billableHours } = USAGE[part](owner, start, start + DAY_MS, now);
      if (share <= 0) return { usd: 0, basis: null, share: 0, poolUsd: 0, rateUsd: 0 };
      const figure = reported.get(`${day} ${part}`);
      const rateUsd = billableHours * rate[part].usdPerHour;
      const poolUsd = figure?.amountUsd ?? rateUsd;
      return {
        usd: share * poolUsd,
        basis: !figure ? rate[part].basis : figure.settled ? 'aws_bill' : 'aws_estimate',
        ...{ share, poolUsd, rateUsd },
      };
    };
    days.push({ day, hosting: cost('hosting'), database: cost('database') });
  }
  return days;
}

/** What the app has of both now, and what a day of that costs. */
export function currentProductionCost(
  owner: CostOwner,
  now = Date.now(),
): Record<
  ProductionCostPart,
  { usdPerDay: number } & Pick<CostPartInfo, 'sharePercent' | 'usdPerHour' | 'rateBasis'>
> {
  const rate = rates(now);
  const read = (part: ProductionCostPart) => {
    const from = now - 60_000;
    const { share, billableHours } = USAGE[part](owner, from, now, now);
    const { usdPerHour, basis } = rate[part];
    return {
      usdPerDay: share * billableHours * usdPerHour * (DAY_MS / (now - from)),
      sharePercent: share > 0 ? share * 100 : null,
      usdPerHour,
      rateBasis: basis,
    };
  };
  const [hosting, database] = PARTS.map(read);
  return { hosting: hosting!, database: database! };
}

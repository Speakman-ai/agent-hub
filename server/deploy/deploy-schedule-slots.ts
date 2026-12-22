/**
 * Finds the most recent moment a deploy schedule was due.
 *
 * node-cron only looks forward and only runs a task when its heartbeat lands on
 * the matching second, so recovering a missed deploy needs the backward
 * question answered separately. Field parsing follows node-cron rather than
 * `cron-match.ts`: both day fields must match (not either), and quirks such as
 * weekday `7` becoming `0` before ranges expand are kept, so recovery never
 * finds a slot the schedule's own task would not have run.
 */

export interface CronFields {
  seconds: number[];
  minutes: number[];
  hours: number[];
  daysOfMonth: Set<number>;
  months: Set<number>;
  weekdays: Set<number>;
}

const MONTH_NAMES = [
  'january',
  'february',
  'march',
  'april',
  'may',
  'june',
  'july',
  'august',
  'september',
  'october',
  'november',
  'december',
];
const WEEKDAY_NAMES = [
  'sunday',
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
];

const SECOND_MS = 1000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

function replaceNames(field: string, names: string[], firstValue: number): string {
  let out = field;
  for (const list of [names, names.map((n) => n.slice(0, 3))]) {
    list.forEach((name, i) => {
      out = out.replace(new RegExp(name, 'gi'), String(i + firstValue));
    });
  }
  return out;
}

/**
 * Mirrors node-cron's own expansion, including `parseInt` on whatever is left
 * once ranges are expanded: it accepts `5/10` and reads it as `5`.
 */
function expandField(field: string, fullRange: string): number[] {
  let expanded = field.replace('*', fullRange);
  for (;;) {
    const range = /(\d+)-(\d+)(?:\/(\d+))?/.exec(expanded);
    if (!range) break;
    const a = Number(range[1]);
    const b = Number(range[2]);
    const step = Number(range[3] ?? '1');
    if (step < 1) throw new Error(`invalid cron step in "${field}"`);
    const values: number[] = [];
    for (let v = Math.min(a, b); v <= Math.max(a, b); v += step) values.push(v);
    expanded = expanded.replace(range[0], values.join());
  }
  const values = expanded.split(',').map((part) => parseInt(part, 10));
  if (values.some(Number.isNaN)) throw new Error(`invalid cron field "${field}"`);
  return [...new Set(values)].sort((a, b) => a - b);
}

/** Expand a 5- or 6-field expression that already passed `cron.validate`. */
export function parseCronFields(expr: string): CronFields {
  const parts = expr.trim().split(/\s+/);
  if (parts.length === 5) parts.unshift('0');
  if (parts.length !== 6) throw new Error(`invalid cron expression "${expr}"`);
  const [sec, min, hour, dom, month, dow] = parts as [
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  return {
    seconds: expandField(sec, '0-59'),
    minutes: expandField(min, '0-59'),
    hours: expandField(hour, '0-23'),
    daysOfMonth: new Set(expandField(dom, '1-31')),
    months: new Set(expandField(replaceNames(month, MONTH_NAMES, 1), '1-12')),
    weekdays: new Set(expandField(replaceNames(dow.replace('7', '0'), WEEKDAY_NAMES, 0), '0-6')),
  };
}

/** Returns how far local wall time is ahead of UTC, in ms, at a given instant. */
function offsetReader(timezone: string | null): (instant: number) => number {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone ?? undefined,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  });
  return (instant) => {
    const p: Record<string, number> = {};
    for (const part of fmt.formatToParts(instant)) p[part.type] = Number(part.value);
    const wall = Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!, p.second!);
    return wall - Math.floor(instant / SECOND_MS) * SECOND_MS;
  };
}

/** Latest slot on one local day, given as UTC midnight of that calendar date. */
function latestSlotOnDay(
  fields: CronFields,
  day: number,
  offsetAt: (instant: number) => number,
  after: number,
  atOrBefore: number,
): number | null {
  // Two offsets only when a clock change is near this day.
  const offsets = [...new Set([offsetAt(day - DAY_MS), offsetAt(day + 2 * DAY_MS)])];
  const everyHour = fields.hours.length === 24;
  let latest: number | null = null;

  for (const offset of offsets) {
    const find = (): number | null => {
      for (let h = fields.hours.length - 1; h >= 0; h--) {
        const hourStart = day + fields.hours[h]! * HOUR_MS - offset;
        if (hourStart > atOrBefore) continue;
        if (hourStart + HOUR_MS <= after) return null;
        for (let m = fields.minutes.length - 1; m >= 0; m--) {
          for (let s = fields.seconds.length - 1; s >= 0; s--) {
            const instant = hourStart + fields.minutes[m]! * 60_000 + fields.seconds[s]! * 1000;
            if (instant > atOrBefore) continue;
            if (instant <= after) return null;
            // Wall time that does not exist under this offset (clocks went forward).
            if (offsetAt(instant) !== offset) continue;
            // Second pass through a repeated hour (clocks went back): a job at a
            // fixed hour runs once, one that runs every hour keeps running.
            const repeated = offsets.some((other) => {
              const first = instant + offset - other;
              return other > offset && offsetAt(first) === other;
            });
            if (repeated && !everyHour) continue;
            return instant;
          }
        }
      }
      return null;
    };
    const found = find();
    if (found !== null && (latest === null || found > latest)) latest = found;
  }
  return latest;
}

/**
 * The latest instant in `(after, atOrBefore]` at which the schedule was due, or
 * null when there was none. Days are ruled out with calendar arithmetic, so a
 * long window (a Hub that was off for months) stays cheap.
 */
export function latestDueSlot(
  cronExpr: string,
  timezone: string | null,
  after: number,
  atOrBefore: number,
): number | null {
  if (atOrBefore <= after) return null;
  const fields = parseCronFields(cronExpr);
  const offsetAt = offsetReader(timezone);
  const localDay = (instant: number): number =>
    Math.floor((instant + offsetAt(instant)) / DAY_MS) * DAY_MS;
  const firstDay = localDay(after);
  for (let day = localDay(atOrBefore); day >= firstDay; day -= DAY_MS) {
    const date = new Date(day);
    if (
      !fields.months.has(date.getUTCMonth() + 1) ||
      !fields.daysOfMonth.has(date.getUTCDate()) ||
      !fields.weekdays.has(date.getUTCDay())
    ) {
      continue;
    }
    const slot = latestSlotOnDay(fields, day, offsetAt, after, atOrBefore);
    if (slot !== null) return slot;
  }
  return null;
}

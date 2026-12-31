/**
 * `GET /api/projects/:projectId/production/health`: uptime, restarts and use of a
 * self-running project's production app, and the words web and mobile show for them.
 * All of it is measured by Agent Hub on its own hosts.
 */
import type { ProductionState } from './productionEnvironment.js';

export interface ProductionHealthPoint {
  /** Epoch ms of the first of its ten minutes. */
  at: number;
  /** False when the app was seen down in any of them. */
  up: boolean;
  /** Averages. Null when nothing was measured. */
  cpus: number | null;
  memoryMib: number | null;
  diskMib: number | null;
}

export interface ProductionHealthWire {
  /** Null while nothing was ever started. */
  state: ProductionState | null;
  stopping: boolean;
  detail: string | null;
  commit: string | null;
  liveSince: number | null;
  /** What is reserved for the app. */
  size: { name: string; cpus: number; memoryMib: number; diskGib: number } | null;
  /** Null when the app does not run or its host sent nothing for five minutes. */
  now: { at: number; cpus: number; memoryMib: number; diskMib: number | null } | null;
  /** `uptime` is a part of 1, null when nothing was seen. Time a person had it stopped does not count. */
  day: { uptime: number | null; restarts: number };
  week: { uptime: number | null; restarts: number };
  /** The last 24 hours, oldest first. Times nothing is known of are left out. */
  history: ProductionHealthPoint[];
}

export const PRODUCTION_HEALTH_POLL_MS = 30_000;
export const PRODUCTION_HEALTH_COPY = {
  intro: "Uptime, restarts and use of the live app, measured on Agent Hub's own hosts.",
  empty: 'Nothing runs in production yet. Figures appear a minute after the app is live.',
  waiting: 'No figures from its host in the last five minutes.',
  loadFailed: 'The figures of the production app could not be loaded.',
  chart: 'Last 24 hours',
} as const;

/** `99.9%`. Never rounded up to 100% when there was a break. */
export function uptimeText(part: number | null): string {
  if (part === null) return 'Not known yet';
  if (part === 1) return '100%';
  return `${(Math.floor(part * 1000) / 10).toFixed(1)}%`;
}

export function durationText(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  if (days) return `${days} d ${hours} h`;
  return hours ? `${hours} h ${minutes % 60} min` : `${minutes} min`;
}

const mib = (value: number): string =>
  value >= 1024 ? `${(value / 1024).toFixed(1)} GiB` : `${Math.round(value)} MiB`;

export interface UsageRow {
  key: 'cpus' | 'memoryMib' | 'diskMib';
  label: string;
  /** Such as `0.12 of 0.5 cores`. */
  text: string;
  /** 0 to 100. Null when it was not measured. */
  percent: number | null;
}

/** CPU, memory and disk against what is reserved. Empty while nothing was started. */
export function usageRows({ now, size }: Pick<ProductionHealthWire, 'now' | 'size'>): UsageRow[] {
  if (!size) return [];
  const limits = { cpus: size.cpus, memoryMib: size.memoryMib, diskMib: size.diskGib * 1024 };
  const row = (
    key: UsageRow['key'],
    label: string,
    show: (v: number) => string,
    unit = '',
  ): UsageRow => {
    const used = now?.[key] ?? null;
    return {
      ...{ key, label },
      text:
        used === null
          ? `Not measured, ${show(limits[key])}${unit} reserved`
          : `${show(used)} of ${show(limits[key])}${unit}`,
      percent: used === null ? null : Math.min(100, (used / limits[key]) * 100),
    };
  };
  return [
    row('cpus', 'CPU', (v) => String(Number(v.toFixed(2))), ' cores'),
    row('memoryMib', 'Memory', mib),
    row('diskMib', 'Disk', mib),
  ];
}

export interface HealthBar {
  at: number;
  up: boolean;
  /** Of what is reserved, 0 to 100, null when it was not measured. */
  cpu: number | null;
  memory: number | null;
}

/** The history as bars of `perBar` points, so that a phone has room for a day. */
export function healthBars(
  { history, size }: Pick<ProductionHealthWire, 'history' | 'size'>,
  perBar = 1,
): HealthBar[] {
  if (!size) return [];
  const width = perBar * 10 * 60_000;
  const groups = new Map<number, ProductionHealthPoint[]>();
  for (const p of history) {
    const at = Math.floor(p.at / width) * width;
    groups.set(at, [...(groups.get(at) ?? []), p]);
  }
  const part = (points: ProductionHealthPoint[], key: 'cpus' | 'memoryMib', limit: number) => {
    const known = points.map((p) => p[key]).filter((v): v is number => v !== null);
    if (!known.length) return null;
    return Math.min(100, (known.reduce((a, b) => a + b, 0) / known.length / limit) * 100);
  };
  return [...groups].map(([at, points]) => ({
    ...{ at, up: points.every((p) => p.up) },
    cpu: part(points, 'cpus', size.cpus),
    memory: part(points, 'memoryMib', size.memoryMib),
  }));
}

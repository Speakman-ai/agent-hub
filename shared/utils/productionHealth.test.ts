import { describe, expect, it } from 'vitest';
import {
  durationText,
  healthBars,
  uptimeText,
  usageRows,
  type ProductionHealthPoint,
} from './productionHealth.js';

const size = { name: 'small', cpus: 0.5, memoryMib: 1024, diskGib: 10 };
const point = (n: number, over: Partial<ProductionHealthPoint> = {}): ProductionHealthPoint => ({
  ...{ at: n * 600_000, up: true, cpus: 0.25, memoryMib: 512, diskMib: null },
  ...over,
});

describe('the figures of a production app', () => {
  it('never rounds a break away', () => {
    expect([1, 0.9999, 0.5, 0, null].map(uptimeText)).toEqual([
      ...['100%', '99.9%', '50.0%', '0.0%', 'Not known yet'],
    ]);
  });

  it('says how long something has been so', () => {
    const minute = 60_000;
    expect([0, 5 * minute, 125 * minute, 1500 * minute].map(durationText)).toEqual([
      ...['0 min', '5 min', '2 h 5 min', '1 d 1 h'],
    ]);
  });

  it('shows use against what is reserved, and what was not measured', () => {
    const now = { at: 1, cpus: 0.123, memoryMib: 1536, diskMib: null };
    expect(usageRows({ now, size })).toEqual([
      { key: 'cpus', label: 'CPU', text: '0.12 of 0.5 cores', percent: 24.6 },
      { key: 'memoryMib', label: 'Memory', text: '1.5 GiB of 1.0 GiB', percent: 100 },
      { key: 'diskMib', label: 'Disk', text: 'Not measured, 10.0 GiB reserved', percent: null },
    ]);
    expect(usageRows({ now, size: null })).toEqual([]);
  });

  it('joins points to bars, down when any of them was', () => {
    const history = [point(0), point(1, { up: false, cpus: null }), point(3, { cpus: null })];
    expect(healthBars({ history, size }, 3)).toEqual([
      { at: 0, up: false, cpu: 50, memory: 50 },
      { at: 1_800_000, up: true, cpu: null, memory: 50 },
    ]);
  });
});

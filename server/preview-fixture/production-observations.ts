/**
 * A day of figures and some output for the production apps of
 * `production-environment.ts`. A preview has no production hosts, so nothing adds to
 * them: "now" goes stale five minutes after the preview started, the day stays.
 */
import { getActiveOrgId, getOrgsDb } from '../orgs.js';
import { getInstance } from '../preview/production-environment-store.js';
import { outputState, storeOutput } from '../preview/production-output.js';
import type { ProductionOutputLine } from '../finalize/production-job-wire.js';
import type { Project } from '../types.js';

const MINUTE = 60_000;
const DAY_MINUTES = 24 * 60;

interface Seed {
  /** Minutes ago, from and to. */
  down: [number, number];
  restarts: number;
  /** Seconds ago, stream, text. */
  output: Array<[number, ProductionOutputLine['stream'], string]>;
}

export const OBSERVATION_SEEDS: Record<string, Seed> = {
  'self-running-paused': {
    down: [312, 305],
    restarts: 2,
    output: [
      [95, 'stdout', 'Server started on port 3000'],
      [64, 'stdout', 'GET / 200 in 12 ms'],
      [31, 'stdout', 'WARN the cache is almost full'],
      [12, 'stderr', 'ERROR could not read the order 1042: timeout'],
    ],
  },
  'self-running-settings': {
    down: [40, 0],
    restarts: 5,
    output: [[2400, 'stderr', 'Error: connect ECONNREFUSED db:5432']],
  },
};

export function seedProductionObservations(project: Project, now = Date.now()): void {
  const seed = OBSERVATION_SEEDS[project.id];
  const instance = getInstance(`fixture-${project.id}`);
  if (!seed || !instance || outputState(instance.id) !== 'not_read') return;
  const minute = Math.floor(now / MINUTE);
  const insert = getOrgsDb().prepare(
    `INSERT OR REPLACE INTO production_minutes
       (org_id, project_id, minute, up, restarts, cpus, memory_mib, disk_mib)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const [from, to] = seed.down;
  getOrgsDb().transaction(() => {
    for (let ago = DAY_MINUTES - 1; ago >= 0; ago--) {
      const up = ago > from || ago < to;
      const wave = (1 + Math.sin(ago / 90)) / 2;
      const figures = up ? [0.05 + wave * 0.2, 380 + wave * 240, 610] : [null, null, null];
      const restarts = ago === from ? seed.restarts : 0;
      insert.run(getActiveOrgId(), project.id, minute - ago, up ? 1 : 0, restarts, ...figures);
    }
  })();
  const lines = seed.output.map(([ago, stream, text]) => ({
    at: new Date(now - ago * 1000).toISOString().replace('Z', '000000Z'),
    ...{ stream, text },
  }));
  const batch = { instanceId: instance.id, service: 'web', lines, cut: false };
  storeOutput({ project, instance, batch, mask: (line) => line, now });
}

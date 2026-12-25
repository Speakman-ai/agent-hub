/** Hub side of environment-boot.ts: stores what an environment's boot took. */
import type { DbHandle } from '../db.js';
import { openOrgDatabases } from '../org-databases.js';
import type { EnvironmentBoot } from './environment-boot.js';
import { recordEnvironmentBoot } from './metrics.js';

export interface EnvironmentBootEvent {
  orgId: string;
  projectId: string;
  /** Queue job name: `qa-<sha>` or `pr-<number>`. */
  label: string;
  backend: 'local' | 'remote';
  /** `lost`: the runner went away before the environment was ready. */
  outcome: 'ready' | 'failed' | 'lost';
  boot: EnvironmentBoot;
}

function orgHandle(orgId: string): DbHandle | null {
  const orgs = openOrgDatabases();
  // Runner jobs of an install without orgs are filed under `default`.
  return (
    (orgs.find((o) => o.orgId === orgId) ?? (orgId && orgId !== 'default' ? null : orgs[0]))
      ?.handle ?? null
  );
}

/** Written to the database of the org the environment belongs to. Never throws. */
export function saveEnvironmentBoot(
  event: EnvironmentBootEvent,
  handleOf: (orgId: string) => DbHandle | null = orgHandle,
): void {
  const { boot } = event;
  const took = Object.entries(boot.phases)
    .map(([phase, ms]) => `${phase}=${Math.round(ms / 1000)}s`)
    .join(' ');
  console.log(
    `[environment-boot] project=${event.projectId} job=${event.label} ${event.outcome} layer_cache=${boot.layerCache} ${took}`,
  );
  try {
    const handle = handleOf(event.orgId);
    if (!handle) return;
    recordEnvironmentBoot(
      { stmts: handle.stmts },
      {
        projectId: event.projectId,
        environment: event.label.startsWith('qa-') ? 'qa' : 'pr',
        backend: event.backend,
        outcome: event.outcome,
        boot,
      },
    );
  } catch (err) {
    console.warn(
      `[environment-boot] not recorded: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Settings of the production host pool. The owner's switch and host count are in
 * config.json; which Auto Scaling group it is and what a host holds come from
 * Terraform (`ops/terraform/production-pool.tf`). Both sides have to be there.
 */
import config from '../config.js';
import { secondaryHubReason } from '../second-hub.js';
import type { ProductionResources } from './production-app-size.js';

export interface ProductionPoolSettings {
  /** The owner turned it on, and this is the live Hub. */
  enabled: boolean;
  /** Null until Terraform has created the pool. */
  cloud: { asg: string; region: string; host: ProductionResources } | null;
  /** Never above what Terraform allows. */
  maxHosts: number;
}

function positive(env: NodeJS.ProcessEnv, name: string): number {
  const n = Number(env[`AGENT_HUB_PRODUCTION_POOL_${name}`]?.trim() || NaN);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export function productionPoolSettings(
  env: NodeJS.ProcessEnv = process.env,
): ProductionPoolSettings {
  const asg = env.AGENT_HUB_PRODUCTION_POOL_ASG?.trim() ?? '';
  const region = env.AGENT_HUB_PRODUCTION_POOL_REGION?.trim() ?? '';
  const host = {
    cpus: positive(env, 'HOST_CPUS'),
    memoryMib: positive(env, 'HOST_MEMORY_MIB'),
    diskGib: positive(env, 'HOST_DISK_GIB'),
  };
  const ceiling = Math.floor(positive(env, 'MAX_HOSTS'));
  const complete = asg && region && host.cpus && host.memoryMib && host.diskGib && ceiling;
  const second = secondaryHubReason(env) !== null;
  return {
    enabled: config.productionPoolEnabled && !second,
    cloud: complete && !second ? { asg, region, host } : null,
    maxHosts: Math.min(ceiling, config.productionPoolMaxHosts ?? ceiling),
  };
}

/**
 * What Terraform says about the database service (`ops/terraform/production-database.tf`).
 * It has no switch of its own: new databases need the production hosts turned on.
 */
import { secondaryHubReason } from '../second-hub.js';
import { productionPoolSettings } from './production-pool-settings.js';

export interface ProductionDatabaseService {
  instance: string;
  region: string;
  /** The secret RDS keeps the admin password in. */
  adminSecretArn: string;
  subnetGroup: string;
  securityGroup: string;
  parameterGroup: string;
  backupBucket: string;
  maxApps: number;
  appStorageBytes: number;
  retentionDays: number;
  finalBackupDays: number;
}

export interface ProductionDatabaseSettings {
  /** New databases may be made. Those there are looked after either way. */
  enabled: boolean;
  /** Null until Terraform has created the service, and in a second Hub. */
  service: ProductionDatabaseService | null;
}

export function productionDatabaseSettings(
  env: NodeJS.ProcessEnv = process.env,
): ProductionDatabaseSettings {
  const text = (name: string): string => env[`AGENT_HUB_PRODUCTION_DATABASE_${name}`]?.trim() ?? '';
  const whole = (name: string): number => {
    const n = Number(text(name) || NaN);
    return Number.isInteger(n) && n > 0 ? n : 0;
  };
  const service: ProductionDatabaseService = {
    instance: text('INSTANCE'),
    region: text('REGION'),
    adminSecretArn: text('ADMIN_ARN'),
    subnetGroup: text('SUBNET_GROUP'),
    securityGroup: text('SECURITY_GROUP'),
    parameterGroup: text('PARAMETER_GROUP'),
    backupBucket: text('BACKUP_BUCKET'),
    maxApps: whole('MAX_APPS'),
    appStorageBytes: whole('APP_STORAGE_GIB') * 1024 ** 3,
    retentionDays: whole('RETENTION_DAYS'),
    finalBackupDays: whole('FINAL_BACKUP_DAYS'),
  };
  const complete = Object.values(service).every(Boolean);
  if (!complete || secondaryHubReason(env)) return { enabled: false, service: null };
  return { enabled: productionPoolSettings(env).enabled, service };
}

/**
 * An environment's `migrate:` block: the command that brings the production database
 * to the shape a commit needs. Agent Hub runs it before visitors reach that commit
 * (`preview/production-database-migration.ts`).
 */
import { DeployConfigError } from './deploy-config-error.js';

export interface DeployMigrateConfig {
  /** Shell command, run in the image of the app. */
  run: string;
  /** The compose service whose image and variables it runs with. Null: the one visitors reach. */
  service: string | null;
  timeoutMinutes: number;
}

export const MIGRATE_DEFAULT_MINUTES = 10;
export const MIGRATE_MAX_MINUTES = 60;
const KEYS = ['run', 'service', 'timeout_minutes'];

/** Null when there is no block. Throws {@link DeployConfigError}. */
export function parseMigrateConfig(
  raw: unknown,
  hosting: unknown,
  envName: string,
): DeployMigrateConfig | null {
  if (raw === undefined || raw === null) return null;
  const fail = (message: string): never => {
    throw new DeployConfigError('invalid_migrate', `environment "${envName}": ${message}`);
  };
  // Anywhere else nothing would run it, and leaving it out silently would deploy code
  // against a database it does not fit.
  if (hosting !== 'hub') {
    return fail(
      '"migrate" needs "hosting: hub": only the app Agent Hub runs has a production database.',
    );
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return fail(`"migrate" must be a mapping with ${KEYS.join(', ')}.`);
  }
  const block = raw as Record<string, unknown>;
  for (const key of Object.keys(block)) {
    if (!KEYS.includes(key)) {
      fail(`"migrate" has an unknown key "${key}". Allowed: ${KEYS.join(', ')}.`);
    }
  }
  const { run, service } = block;
  const timeout = block.timeout_minutes ?? MIGRATE_DEFAULT_MINUTES;
  if (typeof run !== 'string' || !run.trim()) return fail('"migrate.run" is required.');
  if (
    service !== undefined &&
    service !== null &&
    (typeof service !== 'string' || !service.trim())
  ) {
    return fail('"migrate.service", when present, must name a compose service.');
  }
  if (
    typeof timeout !== 'number' ||
    !Number.isInteger(timeout) ||
    timeout < 1 ||
    timeout > MIGRATE_MAX_MINUTES
  ) {
    return fail(
      `"migrate.timeout_minutes" must be a whole number from 1 to ${MIGRATE_MAX_MINUTES}.`,
    );
  }
  return {
    run,
    service: typeof service === 'string' ? service.trim() : null,
    timeoutMinutes: timeout,
  };
}

/** Back to the deploy.yaml shape. */
export function migrateToDocument(migrate: DeployMigrateConfig): Record<string, unknown> {
  return {
    run: migrate.run,
    ...(migrate.service && { service: migrate.service }),
    timeout_minutes: migrate.timeoutMinutes,
  };
}

/**
 * `.agent-hub/scheduled-checks.yaml`: checks that are too slow for every Finalize
 * run and go off on a schedule instead.
 *
 *   version: 1
 *   checks:
 *     nightly-links:
 *       title: Links in the docs resolve
 *       schedule: '0 8 * * 0'   # cron, UTC
 *       help: What to do about a failure. Shown on the card.   (optional)
 *       timeout_minutes: 90                                    (optional)
 *       jobs: { ... }           # as in ci.yaml
 */
import cron from 'node-cron';
import { parse as parseYaml, stringify } from 'yaml';
import { z } from 'zod';
import { parseCiConfig, type CiConfig } from '../finalize/ci-config.js';

export const SCHEDULED_CHECKS_PATH = '.agent-hub/scheduled-checks.yaml';

const FileSchema = z
  .object({
    version: z.literal(1),
    checks: z.record(
      z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/, 'use lowercase letters, digits and hyphens'),
      z
        .object({
          title: z.string().trim().min(1).max(120),
          schedule: z
            .string()
            .refine((s) => cron.validate(s), { message: 'not a valid cron expression' }),
          help: z.string().trim().max(4000).optional(),
          timeout_minutes: z.number().optional(),
          jobs: z.record(z.string(), z.unknown()),
        })
        .strict(),
    ),
  })
  .strict();

export interface ScheduledCheck {
  id: string;
  title: string;
  schedule: string;
  help: string | null;
  config: CiConfig;
}

/** Throws with what is wrong with the file. */
export function parseScheduledChecks(text: string): ScheduledCheck[] {
  const parsed = FileSchema.safeParse(parseYaml(text));
  if (!parsed.success) {
    throw new Error(
      parsed.error.issues.map((i) => `${i.path.join('.') || 'file'}: ${i.message}`).join('; '),
    );
  }
  return Object.entries(parsed.data.checks).map(([id, check]) => {
    const { title, schedule, help, ...ci } = check;
    const config = parseCiConfig(stringify({ version: 2, on: ['manual'], ...ci }));
    if (!config.ok) throw new Error(`checks.${id}: ${config.error.message}`);
    return { id, title, schedule, help: help ?? null, config: config.config };
  });
}

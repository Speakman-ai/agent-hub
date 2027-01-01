/**
 * `.agent-hub/test-data.yaml`: which files only hold the test data of the
 * project's preview and QA environments.
 *
 *   version: 1
 *   paths: [server/preview-fixture/**]
 *   jobs: [test-data, lint]   # ci.yaml jobs such a file can affect
 *
 * After a commit that touches nothing but `paths`, Finalize runs only `jobs`
 * and reviews only that commit (test-data-carry-over.ts). So list every job that
 * tests, type-checks or lints those files. Without the file every job runs again.
 *
 * A sidecar for the reason base-drift.yaml is one: a Hub without support for a
 * new ci.yaml key could not run the repo's Finalize.
 */
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { BASE_DRIFT_RULES_PATH } from './base-drift-rules.js';
import { DEFAULT_CI_CONFIG_RELATIVE_PATH } from './finalize-keys.js';
import { FIRST_JOBS_PATH } from './first-jobs.js';
import { matchesAnyGlob } from './flake-recovery.js';

export const TEST_DATA_RULES_PATH = '.agent-hub/test-data.yaml';

/** These decide what is checked, so no glob makes them test data. */
const CHECK_SETTINGS = new Set([
  TEST_DATA_RULES_PATH,
  BASE_DRIFT_RULES_PATH,
  FIRST_JOBS_PATH,
  DEFAULT_CI_CONFIG_RELATIVE_PATH,
]);

const list = z
  .array(z.string().trim().min(1))
  .min(1)
  .transform((entries) => [...new Set(entries)]);

const rulesSchema = z.object({ version: z.literal(1), paths: list, jobs: list }).strict();

export type TestDataRules = z.infer<typeof rulesSchema>;

export function parseTestDataRules(
  text: string,
): { ok: true; rules: TestDataRules } | { ok: false; error: string } {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  const parsed = rulesSchema.safeParse(raw);
  if (parsed.success) return { ok: true, rules: parsed.data };
  const issue = parsed.error.issues[0]!;
  return { ok: false, error: `${issue.path.join('.') || '(root)'}: ${issue.message}` };
}

export function isTestDataPath(path: string, rules: Pick<TestDataRules, 'paths'>): boolean {
  return !CHECK_SETTINGS.has(path) && matchesAnyGlob(path, rules.paths);
}

/**
 * `.agent-hub/base-drift.yaml`: the registry files of a repo, which most
 * branches add an entry to and so keep conflicting in.
 *
 *   version: 1
 *   registries:
 *     - path: .agent-hub/features.yaml
 *       merge: additive    # conflicts that only add entries resolve themselves
 *       jobs: [registries] # jobs that check this file's content
 *   clean_merge_jobs: [consistency]
 *
 * `merge: additive` lets the Finalize rebase keep both sides' entries
 * (additive-merge.ts); YAML and JSON only, since the result has to be checked.
 * When registry conflicts are all that collided, the `fast` policy re-runs
 * just their `jobs`. Those may be left out for an additive registry no job
 * checks.
 *
 * `clean_merge_jobs` names short ci.yaml jobs that compare a whole-repo list
 * against a rule. They run on the combined code when the base gained changes
 * after validation that merge cleanly (clean-merge.ts). Without them such a
 * base is pushed onto as it is.
 *
 * A sidecar like ci-mirror.yaml, not ci.yaml keys: the ci.yaml parser rejects
 * unknown keys, and the deployed Hub parses the file, so a Hub without support
 * for a new key could not run the repo's Finalize at all.
 */
import { readFile } from 'fs/promises';
import path from 'path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { canMergeAdditively } from './additive-merge.js';
import { expandJobInstances, type CiConfig } from './ci-config-jobs.js';

export const BASE_DRIFT_RULES_PATH = '.agent-hub/base-drift.yaml';

const nonEmpty = z.string().trim().min(1);

const registrySchema = z
  .object({
    path: nonEmpty,
    jobs: z.array(nonEmpty).default([]),
    merge: z.literal('additive').optional(),
  })
  .strict()
  .refine((r) => r.merge === 'additive' || r.jobs.length > 0, {
    path: ['jobs'],
    message: 'name the jobs that check this file',
  })
  .refine((r) => r.merge !== 'additive' || canMergeAdditively(r.path), {
    path: ['merge'],
    message: 'only YAML and JSON files can merge additively',
  });

const rulesSchema = z
  .object({
    version: z.literal(1),
    registries: z.array(registrySchema).default([]),
    clean_merge_jobs: z.array(nonEmpty).default([]),
    // Accepted so files that still list job inputs stay valid; nothing reads it.
    jobs: z.unknown().optional(),
  })
  .strict()
  .transform(({ version, registries, clean_merge_jobs }) => ({
    version,
    registries,
    cleanMergeJobs: [...new Set(clean_merge_jobs)],
  }));

export type BaseDriftRules = z.infer<typeof rulesSchema>;

/** Files whose conflicts the Hub merges by keeping both sides. */
export function additivePathsOf(rules: BaseDriftRules | null): string[] {
  return (rules?.registries ?? []).filter((r) => r.merge === 'additive').map((r) => r.path);
}

export function parseBaseDriftRules(
  text: string,
): { ok: true; rules: BaseDriftRules } | { ok: false; error: string } {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  const parsed = rulesSchema.safeParse(raw);
  if (parsed.success) return { ok: true, rules: parsed.data };
  const issue = parsed.error.issues[0];
  return { ok: false, error: `${issue.path.join('.') || '(root)'}: ${issue.message}` };
}

/** The worktree's rules, or null (nothing kept on their account) without a usable file. */
export async function loadBaseDriftRules(
  worktreePath: string,
  onWarn?: (message: string) => void,
): Promise<BaseDriftRules | null> {
  let text: string;
  try {
    text = await readFile(path.join(worktreePath, BASE_DRIFT_RULES_PATH), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      onWarn?.(`could not read ${BASE_DRIFT_RULES_PATH}: ${String(err)}`);
    }
    return null;
  }
  const parsed = parseBaseDriftRules(text);
  if (parsed.ok) return parsed.rules;
  onWarn?.(`${BASE_DRIFT_RULES_PATH} is invalid, ignoring it: ${parsed.error}`);
  return null;
}

/** Results that carry into the next round, and the ci config they were produced with. */
export interface JobReuse {
  keys: Set<string>;
  config: CiConfig;
}

/**
 * The kept results that still hold under `next`, the config the rebase left
 * behind. A result holds when its job is defined the same and its steps sit at
 * the same indexes, which are the step rows' key. Jobs added after the existing
 * ones move nothing; any other change of layout drops every result.
 */
export function reuseUnderConfig(reuse: JobReuse, next: CiConfig): Set<string> {
  const prev = reuse.config;
  const shared = (c: CiConfig): string => JSON.stringify({ ...c, jobs: null });
  if (shared(prev) !== shared(next)) return new Set();
  const layout = (c: CiConfig): string[] =>
    expandJobInstances(c, {}).map((i) =>
      JSON.stringify([i.jobId, i.matrixKey, i.runsOn, i.steps.length, i.cache?.length ?? 0]),
    );
  const after = layout(next);
  if (layout(prev).some((entry, i) => after[i] !== entry)) return new Set();
  const same = (jobId: string): boolean =>
    JSON.stringify(prev.jobs[jobId]) === JSON.stringify(next.jobs[jobId]);
  return new Set([...reuse.keys].filter((key) => same(key.split('\u0000')[0])));
}

/** `lint`, or `test (7 of 13)` when only some of a job's instances are kept. */
export function describeReusedJobs(keys: ReadonlySet<string>, config: CiConfig): string[] {
  const kept = new Map<string, number>();
  for (const key of keys) {
    const jobId = key.split('\u0000')[0];
    kept.set(jobId, (kept.get(jobId) ?? 0) + 1);
  }
  const totals = new Map<string, number>();
  for (const i of expandJobInstances(config, {})) {
    totals.set(i.jobId, (totals.get(i.jobId) ?? 0) + 1);
  }
  return [...kept]
    .map(([jobId, n]) => {
      const total = totals.get(jobId) ?? n;
      return n < total ? `${jobId} (${n} of ${total})` : jobId;
    })
    .sort();
}

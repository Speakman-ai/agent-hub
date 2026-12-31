/**
 * Masks what a runner agent reports about a job, with the secrets the job was given.
 * Agents mask their own output. This is for agents of an earlier release, whose
 * error of a failed container start has the whole `docker run` command in it.
 */
import { getOrgsDb } from '../orgs.js';
import { envRedactor, maskStartCommandValues, type Redact } from '../secret-env.js';

const MAX_CACHED = 200;
const redactors = new Map<string, Redact>();

export function runnerJobRedactor(jobId: string): Redact {
  const cached = redactors.get(jobId);
  if (cached) return cached;
  const raw = getOrgsDb()
    .prepare('SELECT spec_json FROM runner_jobs WHERE id = ?')
    .pluck()
    .get(jobId) as string | null | undefined;
  let env: NodeJS.ProcessEnv = {};
  try {
    env = (JSON.parse(raw ?? '{}') as { env?: NodeJS.ProcessEnv }).env ?? {};
  } catch {
    // Not a job an agent could have run. The command is still masked.
  }
  const byValue = envRedactor(env);
  const redact: Redact = (text) => byValue(maskStartCommandValues(text));
  if (redactors.size >= MAX_CACHED) redactors.delete(redactors.keys().next().value!);
  redactors.set(jobId, redact);
  return redact;
}

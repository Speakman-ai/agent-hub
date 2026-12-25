/**
 * How environment containers and graph volumes are marked, and how they are
 * found again. Two kinds of owner stamp exist:
 *
 *   - a Hub that ran the environment on its own docker host: hub, org and
 *     creation time (`preview/environment-reaper.ts` sweeps these);
 *   - a fleet agent: its workspace directory and the runner job
 *     (`runner-agent-leftovers.ts` sweeps these).
 *
 * A resource without a stamp is never removed by a sweep. Part of the
 * runner-agent bundle: no Hub imports.
 */
import type { DockerRunFn } from '../preview/docker-run.js';
import { ENVIRONMENT_LABEL } from './runner-environment.js';

/** Identity of the Hub that created the resource (`hub-instance-id.ts`). */
export const ENVIRONMENT_HUB_LABEL = 'agent-hub.prenv.hub';
export const ENVIRONMENT_ORG_LABEL = 'agent-hub.prenv.org';
/** Epoch ms, on the clock of the process that created the resource. */
export const ENVIRONMENT_CREATED_LABEL = 'agent-hub.prenv.created';
/** Epoch ms on the same clock by which the container has ended itself. */
export const ENVIRONMENT_EXPIRES_LABEL = 'agent-hub.prenv.expires';
/** Host path of the fleet agent's workspace; one agent holds it at a time. */
export const ENVIRONMENT_AGENT_LABEL = 'agent-hub.prenv.agent-workspace';
/** Runner job the fleet agent was running. */
export const ENVIRONMENT_JOB_LABEL = 'agent-hub.prenv.job';

const ENVIRONMENT_VOLUME_RE = /^prenv-.+-graph$/;

export interface EnvironmentResource {
  name: string;
  /** The environment key, empty when unlabelled. */
  key: string;
  hub: string;
  org: string;
  /** Null when absent or not a number. */
  createdAt: number | null;
  expiresAt: number | null;
  agentWorkspace: string;
  jobId: string;
}

const FIELDS = {
  key: ENVIRONMENT_LABEL,
  hub: ENVIRONMENT_HUB_LABEL,
  org: ENVIRONMENT_ORG_LABEL,
  created: ENVIRONMENT_CREATED_LABEL,
  expires: ENVIRONMENT_EXPIRES_LABEL,
  agentWorkspace: ENVIRONMENT_AGENT_LABEL,
  jobId: ENVIRONMENT_JOB_LABEL,
} as const;

/** Values go through Go's `json`, so a tab or newline in a label cannot forge a row. */
function rowFormat(nameField: '.Names' | '.Name'): string {
  const labels = Object.entries(FIELDS).map(
    ([field, label]) => `"${field}":{{json (.Label "${label}")}}`,
  );
  return `{"name":{{json ${nameField}}},${labels.join(',')}}`;
}

/** Throws on anything that is not a row: a listing we cannot read is not an empty one. */
export function parseEnvironmentResources(stdout: string): EnvironmentResource[] {
  return stdout
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => {
      const row = JSON.parse(line) as Record<string, unknown>;
      const text = (field: string) =>
        typeof row[field] === 'string' ? (row[field] as string) : '';
      const name = text('name');
      if (!name) throw new Error('docker listed a resource without a name');
      const time = (field: string) => (/^\d+$/.test(text(field)) ? Number(text(field)) : null);
      return {
        name,
        key: text('key'),
        hub: text('hub'),
        org: text('org'),
        createdAt: time('created'),
        expiresAt: time('expires'),
        agentWorkspace: text('agentWorkspace'),
        jobId: text('jobId'),
      };
    });
}

async function list(run: DockerRunFn, argv: string[]): Promise<EnvironmentResource[]> {
  const out = await run(argv);
  if (!out.ok) throw new Error(`${argv.slice(0, 3).join(' ')} failed: ${out.stderr.trim()}`);
  return parseEnvironmentResources(out.stdout);
}

/** Every container labelled as an environment, running or not. Throws when docker cannot say. */
export const listEnvironmentContainers = (run: DockerRunFn): Promise<EnvironmentResource[]> =>
  list(run, [
    'docker',
    'ps',
    '-a',
    '--filter',
    `label=${ENVIRONMENT_LABEL}`,
    '--format',
    rowFormat('.Names'),
  ]);

/** Every volume named like an environment's graph volume. Throws when docker cannot say. */
export const listEnvironmentVolumes = async (run: DockerRunFn): Promise<EnvironmentResource[]> =>
  (
    await list(run, [
      'docker',
      'volume',
      'ls',
      '--filter',
      'name=prenv-',
      '--format',
      rowFormat('.Name'),
    ])
  ).filter((v) => ENVIRONMENT_VOLUME_RE.test(v.name));

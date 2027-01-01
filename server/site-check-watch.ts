/**
 * Looks at something an app runs as once per version, for each self-running project in
 * every organization, and hands on what it saw.
 *
 * What was seen counts only for the version that gave every answer: a look during which
 * another one took over is thrown away and made again. It stops while the option is off. A
 * pause or a cap does not hold it, since it costs no model run.
 */
import { runInOrg } from './org-context.js';
import type { OrgDatabase } from './org-databases.js';
import type { SiteCheckRecord, SiteVerdict } from './site-check-results.js';
import { SiteVersionChanged } from './site-visit.js';
import type { BroadcastFn, Project } from './types.js';

/** After something that did not answer. */
export const SITE_RETRY_MS = 15 * 60_000;
/** Looks thrown away for one version before the next one waits as long as that. */
export const SITE_QUICK_RETRIES = 3;

export interface SiteChecksDeps {
  broadcast: BroadcastFn;
  orgs: () => OrgDatabase[];
  /** The stored projects of any organization. */
  projectsIn: (orgId: string) => readonly Project[];
  now?: () => number;
  pauseMs?: number;
}

export interface SiteCheckJob {
  /** In the log, and part of no id. */
  label: string;
  /**
   * What answers now: the id it is recorded under, and a key that is another one as soon as
   * something else answers. Null while that is not certain, or there is nothing to look at.
   */
  serving: (project: Project, orgId: string) => { id: string; key: string } | null;
  /** The last look that counted. */
  last: (
    project: Project,
  ) => (Pick<SiteCheckRecord, 'deploymentId'> & { unknown: SiteCheckRecord['unknown'] }) | null;
  /** Null: nothing could be asked, and nothing is recorded. `same` throws once it is another one. */
  look: (at: { project: Project; orgId: string; id: string; same: () => void }) => Promise<{
    result: Record<string, SiteVerdict>;
    record: (current: Project, now: number) => { cardChanged: boolean };
  } | null>;
}

/** A transport that throws once another version answers. */
export const whileSame = <A extends unknown[], R>(
  transport: { get: (...args: A) => Promise<R> },
  same: () => void,
): { get: (...args: A) => Promise<R> } => ({
  get: async (...args) => {
    same();
    // Also an address that fails may have failed because of the switch.
    return await transport.get(...args).finally(same);
  },
});

export function createSiteChecks(
  deps: SiteChecksDeps,
  job: SiteCheckJob,
): { tick: () => Promise<void> } {
  const clock = deps.now ?? (() => Date.now());
  const retryAt = new Map<string, number>();
  const thrownAway = new Map<string, number>();

  async function check(orgId: string, project: Project): Promise<void> {
    const serving = job.serving(project, orgId);
    if (!serving) return;
    const { id } = serving;
    const key = `${orgId}:${project.id}:${id}`;
    if (clock() < (retryAt.get(key) ?? 0)) return;
    const last = job.last(project);
    const silent = Object.values(last?.unknown ?? {}).some((u) => u?.retry);
    if (last?.deploymentId === id && !silent) return;
    const same = (): void => {
      if (job.serving(project, orgId)?.key !== serving.key) throw new SiteVersionChanged();
    };
    let seen: Awaited<ReturnType<SiteCheckJob['look']>>;
    try {
      seen = await job.look({ project, orgId, id, same });
    } catch (err) {
      if (!(err instanceof SiteVersionChanged)) {
        retryAt.set(key, clock() + SITE_RETRY_MS);
        throw err;
      }
      const times = (thrownAway.get(key) ?? 0) + 1;
      thrownAway.set(key, times);
      if (times >= SITE_QUICK_RETRIES) retryAt.set(key, clock() + SITE_RETRY_MS);
      console.warn(`[${job.label}] ${project.id} got another version during its check`);
      return;
    }
    if (!seen) return;
    retryAt.delete(key);
    thrownAway.delete(key);
    // The option was turned off or the project deleted.
    const current = deps.projectsIn(orgId).find((p) => p.id === project.id);
    if (!current?.autonomy?.enabled) return;
    const noAnswer = Object.values(seen.result).find((v) => v.is === 'undecided' && v.retry);
    if (noAnswer?.is === 'undecided') {
      retryAt.set(key, clock() + SITE_RETRY_MS);
      console.warn(`[${job.label}] ${project.id} could not be checked in full: ${noAnswer.reason}`);
    }
    const { cardChanged } = seen.record(current, clock());
    if (cardChanged) deps.broadcast({ type: 'kanban_update', projectId: project.id });
  }

  let running: Promise<void> | null = null;
  return {
    /** Joins a look that is still going. Never rejects. */
    tick() {
      running ??= (async () => {
        for (const { orgId, handle } of deps.orgs()) {
          if (!handle) continue;
          for (const project of deps.projectsIn(orgId).filter((p) => p.autonomy?.enabled)) {
            await runInOrg({ orgId, handle }, () => check(orgId, project)).catch((err: unknown) =>
              console.error(`[${job.label}] ${project.id}:`, err),
            );
          }
        }
      })()
        .catch((err: unknown) => console.error(`[${job.label}] the look failed:`, err))
        .finally(() => {
          running = null;
        });
      return running;
    },
  };
}

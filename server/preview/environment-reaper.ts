/**
 * Removes environments nobody owns any more, whatever step was interrupted.
 *
 * Normal cleanup follows records: an environment's row says what to tear down
 * and retries until it is gone. This sweep starts from the other side, from
 * what exists, and removes whatever has no live owner:
 *
 *   - on this docker host: containers, graph volumes and checkouts of local QA
 *     and PR environments;
 *   - on the runner fleet: queued or running environment jobs. Cancelling one
 *     makes its agent tear the stack down, and lets the fleet scale in.
 *
 * It only looks at resources stamped with this Hub's identity, so Hubs sharing
 * a docker host leave each other alone. Environments from before the stamp
 * existed are reported once and kept. A stack on a fleet host whose agent died
 * is not visible from here; the next agent there removes it
 * (`finalize/runner-agent-leftovers.ts`).
 *
 * A record only protects a resource for as long as the environment can be
 * running: every one has a time limit that needs no Hub, stamped on it. Past
 * that a row still saying `ready` is stale, as in an org nobody has opened since
 * a restart.
 *
 * When unsure, keep it: a listing that fails ends the sweep before anything is
 * removed, a database that cannot be read keeps what it might own, and the
 * owner is looked up again right before each removal.
 */
import type { DockerRunFn } from './docker-run.js';
import {
  listEnvironmentContainers,
  listEnvironmentVolumes,
  type EnvironmentResource,
} from '../finalize/environment-resources.js';
import { CONTAINER_LIFETIME_MARGIN_MS } from '../finalize/runner-environment-common.js';
import { environmentContainerName } from '../finalize/runner-environment.js';
import { sanitizeVolumeName } from '../finalize/runner-exec-args.js';
import {
  cancelRunnerJob,
  listOpenEnvironmentJobs,
  type OpenEnvironmentJob,
} from '../finalize/runner-queue.js';
import type { OrgDatabase } from '../org-databases.js';
import {
  recordEnvironmentCleanup,
  settleVanishedEnvironmentCleanups,
  type EnvironmentCleanupEntry,
} from './environment-cleanup-log.js';
import {
  findEnvironmentOwner,
  type EnvironmentIdentity,
  type EnvironmentOwner,
} from './environment-owner.js';
import {
  listEnvironmentCheckouts,
  localEnvironmentStarting,
  type EnvironmentCheckout,
  type EnvironmentTeardownResult,
} from './pr-environment-runner.js';

/** Runs every five minutes, and once at boot. */
export const ENVIRONMENT_REAPER_CRON = '*/5 * * * *';

/**
 * Younger resources are left alone. Records are written first, but a Hub that
 * is shutting down and its successor can overlap for the length of a restart.
 */
export const ENVIRONMENT_REAPER_GRACE_MS = 2 * 60_000;

export interface EnvironmentSweepResult {
  removed: string[];
  failed: string[];
  /** Resources that look like an environment but say nothing about their Hub. */
  kept: string[];
  /** Why the sweep stopped before removing anything. */
  skipped: string | null;
}

export interface EnvironmentReaperDeps {
  hubId: () => string;
  /** Throws when the orgs cannot be listed. */
  orgs: () => OrgDatabase[];
  /** Null on a host without docker. */
  run: DockerRunFn | null;
  /** The local runner's: stop, verify, and remove the checkout. */
  teardown: (ref: string) => Promise<EnvironmentTeardownResult>;
  /** Refs being started by this process, which their record may not name yet. */
  starting?: (ref: string) => boolean;
  checkouts?: () => Promise<EnvironmentCheckout[]>;
  /** Called after fleet jobs were cancelled. */
  scale: () => void;
  now?: () => number;
  log?: (msg: string) => void;
}

interface Candidate extends EnvironmentIdentity {
  /** Null when no stamp says so. */
  createdAt: number | null;
  /** When its own time limit has passed. */
  expiresAt: number | null;
}

/** Refs become part of a path that is deleted. */
const SAFE_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function createEnvironmentReaper(deps: EnvironmentReaperDeps): {
  sweep: () => Promise<{ local: EnvironmentSweepResult; jobs: EnvironmentSweepResult }>;
} {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((m: string) => console.warn(`[env-reaper] ${m}`));
  const starting = deps.starting ?? localEnvironmentStarting;
  const checkouts = deps.checkouts ?? listEnvironmentCheckouts;
  const reportedKept = new Set<string>();

  const empty = (skipped: string | null = null): EnvironmentSweepResult => ({
    removed: [],
    failed: [],
    kept: [],
    skipped,
  });

  function record(entry: EnvironmentCleanupEntry): void {
    try {
      recordEnvironmentCleanup(entry, now());
    } catch (err) {
      log(`could not record the cleanup of ${entry.ref}: ${message(err)}`);
    }
  }

  /** Looked up from scratch each time, so it holds for the call that follows it. */
  function ownerOf(env: Candidate): EnvironmentOwner {
    if (env.createdAt === null) return { state: 'unknown', reason: 'its age is unknown' };
    if (now() - env.createdAt < ENVIRONMENT_REAPER_GRACE_MS) return { state: 'live' };
    if (starting(env.ref)) return { state: 'live' };
    const owner = findEnvironmentOwner(env, deps.orgs());
    if (owner.state === 'live' && env.expiresAt !== null && now() >= env.expiresAt) {
      return { state: 'gone', reason: 'it is past its time limit' };
    }
    return owner;
  }

  async function sweepLocal(): Promise<EnvironmentSweepResult> {
    if (!deps.run) return empty('docker is not available');
    let hub: string;
    let containers: EnvironmentResource[];
    let volumes: EnvironmentResource[];
    let dirs: EnvironmentCheckout[];
    try {
      hub = deps.hubId();
      deps.orgs();
      containers = await listEnvironmentContainers(deps.run);
      volumes = await listEnvironmentVolumes(deps.run);
      dirs = await checkouts();
    } catch (err) {
      log(`sweep skipped: ${message(err)}`);
      return empty(message(err));
    }

    const result = empty();
    const candidates = new Map<string, Candidate>();
    /** `ref` is null for a volume without labels. */
    const unowned: Array<{ name: string; ref: string | null }> = [];
    const latest = (a: number | null | undefined, b: number | null) =>
      a == null ? b : Math.max(a, b ?? 0);
    const add = (
      ref: string,
      orgId: string,
      stamp: { createdAt: number | null; expiresAt: number | null },
    ) => {
      if (!SAFE_REF_RE.test(ref)) return;
      const known = candidates.get(ref);
      // The newest part decides whether it may still be starting.
      candidates.set(ref, {
        ref,
        key: ref,
        orgId,
        createdAt: latest(known?.createdAt, stamp.createdAt),
        expiresAt: latest(known?.expiresAt, stamp.expiresAt),
      });
    };
    for (const [resources, nameOf] of [
      [containers, environmentContainerName],
      [volumes, (ref: string) => sanitizeVolumeName(environmentContainerName(ref))],
    ] as const) {
      for (const r of resources) {
        // A fleet agent on this host looks after its own.
        if (r.agentWorkspace) continue;
        if (!r.hub) unowned.push({ name: r.name, ref: r.key || null });
        // The name must be the one its key gives: removal goes by name.
        else if (r.hub === hub && r.key && r.name === nameOf(r.key)) add(r.key, r.org, r);
      }
    }
    for (const { ref, owner } of dirs) {
      if (!owner) unowned.push({ name: ref, ref });
      else if (owner.hub === hub) add(ref, owner.org, owner);
    }

    for (const env of candidates.values()) {
      const owner = ownerOf(env);
      if (owner.state === 'live') continue;
      if (owner.state === 'unknown') {
        log(`keeping ${env.ref}: ${owner.reason}`);
        continue;
      }
      // Nothing may be awaited between the lookup above and this call.
      const outcome = await deps
        .teardown(env.ref)
        .catch(
          (err: unknown): EnvironmentTeardownResult => ({ confirmed: false, detail: message(err) }),
        );
      const { confirmed, detail } = outcome;
      (confirmed ? result.removed : result.failed).push(env.ref);
      log(
        confirmed
          ? `removed ${env.ref}: ${owner.reason}`
          : `could not remove ${env.ref} (${owner.reason}), retrying on the next sweep: ${detail}`,
      );
      record({
        kind: 'local',
        ref: env.ref,
        orgId: env.orgId || null,
        outcome: confirmed ? 'removed' : 'failed',
        reason: owner.reason,
        detail,
      });
    }

    const containerNames = new Set(containers.map((c) => sanitizeVolumeName(c.name)));
    for (const { name, ref } of unowned) {
      // A volume goes with its container, which is reported itself.
      if (!ref && containerNames.has(name)) continue;
      const unstamped = { orgId: '', createdAt: 0, expiresAt: null };
      if (ref && ownerOf({ ref, key: ref, ...unstamped }).state === 'live') continue;
      result.kept.push(name);
      if (reportedKept.has(name)) continue;
      reportedKept.add(name);
      const reason = 'it does not say which Hub created it';
      log(`keeping ${name}: ${reason}. Remove it by hand if no Hub on this host uses it.`);
      record({ kind: 'local', ref: name, orgId: null, outcome: 'kept', reason, detail: null });
    }
    try {
      settleVanishedEnvironmentCleanups(new Set([...candidates.keys(), ...result.kept]), now());
    } catch (err) {
      log(`could not update the cleanup log: ${message(err)}`);
    }
    return result;
  }

  function sweepJobs(): EnvironmentSweepResult {
    let jobs: OpenEnvironmentJob[];
    try {
      jobs = listOpenEnvironmentJobs();
      deps.orgs();
    } catch (err) {
      log(`fleet sweep skipped: ${message(err)}`);
      return empty(message(err));
    }
    const result = empty();
    for (const job of jobs) {
      const env = {
        ref: job.id,
        key: job.runId.replace(/^prenv-/, ''),
        orgId: job.orgId,
        createdAt: job.enqueuedAt,
        // A job still queued has not used any of its time.
        expiresAt:
          job.claimedAt !== null && job.maxLifetimeMs !== null
            ? job.claimedAt + job.maxLifetimeMs + CONTAINER_LIFETIME_MARGIN_MS
            : null,
      };
      const owner = ownerOf(env);
      if (owner.state === 'live') continue;
      if (owner.state === 'unknown') {
        log(`keeping job ${job.id}: ${owner.reason}`);
        continue;
      }
      if (!cancelRunnerJob({ jobId: job.id, detail: `no owner: ${owner.reason}`, now: now() })) {
        continue;
      }
      result.removed.push(job.id);
      log(`cancelled fleet job ${job.id}: ${owner.reason}`);
      record({
        kind: 'runner_job',
        ref: job.id,
        orgId: job.orgId,
        outcome: 'removed',
        reason: owner.reason,
        detail: null,
      });
    }
    if (result.removed.length) deps.scale();
    return result;
  }

  let running: Promise<{ local: EnvironmentSweepResult; jobs: EnvironmentSweepResult }> | null =
    null;
  return {
    /** Joins a sweep that is still going. */
    sweep() {
      running ??= (async () => {
        const jobs = sweepJobs();
        return { jobs, local: await sweepLocal() };
      })().finally(() => {
        running = null;
      });
      return running;
    },
  };
}

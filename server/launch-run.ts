/**
 * The launch of a project created with the self-running option: plan an epic from the
 * description, have it approved and built, put the app live and check it. How a person
 * can follow and check one is in `docs/deployment/launch-run.md`.
 *
 * It is recorded when the project is created (`createLaunchRun`) and nowhere else. From
 * then on {@link createLaunchRunner} looks at it every few seconds. Each step works out
 * from what is stored how it stands, so a restart goes on where it was, and only starts
 * something when nothing that was started before is found.
 *
 * Waiting is not failing: an approval, an epic that is being built, a pause or a cap
 * leaves the launch waiting for as long as it takes. What may only take so long is
 * measured here for every step (`countTime`), without the time the project was on hold or
 * the Hub was down. An attempt that failed is counted once. After {@link LAUNCH_MAX_ATTEMPTS} the launch stops, says why, and can be retried
 * from that step.
 *
 * Projects are loaded for the active organization only, so a launch in another one goes
 * on once that is active again, as epics and setups do.
 */
import { currentDbHandle } from './db.js';
import { startEpicAsAgent } from './epic-session-planning.js';
import { defaultBranchCommit } from './finalize/qa-setup.js';
import { openLaunchApproval } from './launch-run-approval.js';
import { LAUNCH_RUN_EVENT } from './launch-run-event.js';
import { LIVE_STEPS, databaseStepData } from './launch-run-live.js';
import { LaunchInterrupted, assertLaunchIsHere, launchIsHere } from './launch-run-org.js';
import { launchPlatform, type LaunchPlatform } from './launch-run-platform.js';
import type { LaunchRunRow, LaunchStepRow } from './launch-run-schema.js';
import { EPIC_STEPS, held } from './launch-run-steps.js';
import {
  getLaunchRun,
  getLaunchStep,
  listLaunchSteps,
  listOpenLaunchRuns,
  patchLaunchRun,
  patchLaunchStep,
} from './launch-run-store.js';
import {
  wait,
  type LaunchRunDeps,
  type LaunchStep,
  type Outcome,
  type StepContext,
} from './launch-run-types.js';
import { listUserIdsBySourceKey } from './notifications-store.js';
import { automaticWorkOwner, automaticWorkRefusal, automaticWorkStop } from './project-autonomy.js';
import { stayInOrg } from './org-work.js';
import { readSetupStatus } from './project-setup-status.js';
import { localAutomationOwner } from './session-ownership.js';
import type { Project } from './types.js';
import { startUnattendedSetup } from './unattended-setup.js';
import {
  LAUNCH_FAILURES,
  LAUNCH_MAX_ATTEMPTS,
  LAUNCH_STEPS,
  LAUNCH_STEP_LABELS,
  LAUNCH_WAITS,
  launchWait,
  type LaunchFailureCode,
  type LaunchReason,
  type LaunchRunWire,
  type LaunchStepId,
  type LaunchWaitCode,
} from '../shared/utils/launchRun.js';

export { LAUNCH_RUN_EVENT } from './launch-run-event.js';

export const LAUNCH_RUN_TICK_MS = 15_000;
const MINUTE = 60_000;
/** A longer gap between two looks is time this organization was not active. None of it counts. */
const MAX_GAP_MS = 4 * LAUNCH_RUN_TICK_MS;
/** Between two attempts, times the number that failed. */
export const LAUNCH_RETRY_MS = MINUTE;
/** The owner is told of a wait that lasted this long, so not of one that passes. */
export const LAUNCH_TELL_AFTER_MS = 2 * MINUTE;

const STEPS: Record<LaunchStepId, LaunchStep> = { ...EPIC_STEPS, ...LIVE_STEPS };

/** Waits that last because automatic work is held, which is then what to say. */
const LAST_WHILE_HELD: readonly LaunchWaitCode[] = [
  'creating_repository',
  'epic_building',
  'epic_finishing',
  'setup_needs_more',
  'deploy_queued',
];

interface LaunchNotice {
  key: string;
  title: string;
  body: string;
}

export const defaultLaunchParts = {
  now: () => Date.now(),
  startSetup: startUnattendedSetup,
  readSetupStatus,
  startEpic: startEpicAsAgent,
  platform: launchPlatform,
};

const reasonText = (code: string): string =>
  code in LAUNCH_FAILURES
    ? LAUNCH_FAILURES[code as LaunchFailureCode]
    : (LAUNCH_WAITS[code as LaunchWaitCode]?.text ?? code);

const notice = (run: LaunchRunRow, what: string, title: string, body: string): string =>
  JSON.stringify({ key: `launch_run:${run.id}:${what}`, title, body } satisfies LaunchNotice);

export function createLaunchRunner(deps: LaunchRunDeps): { tick: () => Promise<void> } {
  const changed = (projectId: string) => deps.broadcast({ type: LAUNCH_RUN_EVENT, projectId });

  /** When each launch was last looked at with work free to go on, and at which attempt. */
  const lastLook = new Map<string, { at: number; attempt: string }>();

  /**
   * Bring the clock of the current step up to date. It runs from one look to the next when
   * automatic work may go on at both. The last look is not stored, so that after a restart
   * nothing of the time the Hub was down is counted.
   */
  function countTime(run: LaunchRunRow, project: Project, dbName: string): void {
    const key = `${dbName}:${project.id}`;
    if (!project.autonomy!.enabled || automaticWorkStop(project)) return void lastLook.delete(key);
    const at = deps.now();
    const step = getLaunchStep(project.id, run.step);
    const attempt = `${step.step}:${step.started_at}`;
    const last = lastLook.get(key);
    lastLook.set(key, { at, attempt });
    const gap = last?.attempt === attempt ? at - last.at : 0;
    if (gap <= 0 || gap > MAX_GAP_MS) return;
    patchLaunchStep(project.id, run.step, { active_ms: step.active_ms + gap });
  }

  function contextOf(run: LaunchRunRow, project: Project): StepContext {
    return {
      deps,
      project,
      run,
      step: getLaunchStep(project.id, run.step),
      ownerUserId: automaticWorkOwner(project) ?? run.created_by ?? localAutomationOwner(),
      now: deps.now(),
    };
  }

  /** How the current step stands, after starting what it needs when that may start now. */
  async function lookAt(ctx: StepContext): Promise<Outcome> {
    const { project, step, now } = ctx;
    const seen = await STEPS[step.step].look(ctx);
    assertLaunchIsHere(ctx);
    if (seen.kind === 'wait') {
      const stop = automaticWorkStop(project);
      if (stop) return LAST_WHILE_HELD.includes(seen.code) ? held(project, stop.reason) : seen;
      return seen.limit && step.active_ms >= seen.limit.ms ? seen.limit.then() : seen;
    }
    if (seen.kind !== 'act') return seen;
    if (now < step.retry_at) return wait('retry', { detail: step.detail });
    const refused = automaticWorkRefusal(project, 'launch', step.step);
    if (refused) return held(project, refused);
    return seen.start();
  }

  /** Store what was found. True when the next step can be looked at. */
  function apply(run: LaunchRunRow, before: LaunchStepRow, out: Outcome): boolean {
    const now = deps.now();
    const projectId = run.project_id;
    const project = deps.findProject(projectId)!;
    // The step may have written its own private part meanwhile.
    const step = getLaunchStep(projectId, before.step);
    const links = {
      session_id: out.links?.sessionId ?? step.session_id,
      deployment_id: out.links?.deploymentId ?? step.deployment_id,
    };
    if (out.kind === 'done') {
      patchLaunchStep(projectId, step.step, {
        ...links,
        ...{ state: out.skipped ? 'skipped' : 'done', reason: null, detail: null },
        ...{ reason_at: null, ended_at: now, started_at: step.started_at ?? now },
      });
      const next = LAUNCH_STEPS[LAUNCH_STEPS.indexOf(step.step) + 1];
      if (!next) return true;
      patchLaunchStep(projectId, next, {
        ...{ state: 'running', started_at: now },
        active_ms: 0,
      });
      patchLaunchRun(projectId, { step: next, state: 'running', told_wait: null });
      return true;
    }
    if (out.kind === 'wait') {
      const { from } = launchWait(out.code);
      const state = from === 'project_owner' || from === 'hub_operator' ? 'waiting' : 'running';
      const detail = out.detail ?? null;
      const same = step.reason === out.code;
      patchLaunchStep(projectId, step.step, {
        ...links,
        ...{ state, reason: out.code, detail },
        reason_at: same ? step.reason_at : now,
      });
      patchLaunchRun(projectId, { state });
      tellOfWait(project, run, out, same ? (step.reason_at ?? now) : now);
      if (!same || step.detail !== detail || step.state !== state) changed(projectId);
      return false;
    }
    fails(project, run, step, out, links);
    return false;
  }

  function fails(
    project: Project,
    run: LaunchRunRow,
    step: LaunchStepRow,
    out: Extract<Outcome, { kind: 'fail' }>,
    links: Pick<LaunchStepRow, 'session_id' | 'deployment_id'>,
  ): void {
    const now = deps.now();
    const attempts =
      step.counted === out.evidence ? step.attempts : step.attempts + (out.count ?? 1);
    const label = LAUNCH_STEP_LABELS[step.step];
    const detail = out.detail?.trim().slice(0, 4000) || null;
    console.warn(
      `[launch] ${project.id}: ${step.step} failed (${attempts}): ${out.code}${detail ? `. ${detail}` : ''}`,
    );
    const failed = {
      ...links,
      attempts,
      counted: out.evidence,
      reason_at: now,
      active_ms: 0,
      ...(out.data !== undefined && { data: out.data }),
    };
    if (!out.final && attempts < LAUNCH_MAX_ATTEMPTS) {
      const why = [reasonText(out.code), detail].filter(Boolean).join(' ');
      const retry = {
        ...{ state: 'running' as const, reason: 'retry' as const, detail: why },
        retry_at: now + attempts * LAUNCH_RETRY_MS,
      };
      patchLaunchStep(project.id, step.step, { ...failed, ...retry });
      if (out.back) goBack(project.id, step.step, out.back, { ...retry, reason_at: now });
      return changed(project.id);
    }
    patchLaunchStep(project.id, step.step, {
      ...failed,
      ...{ state: 'failed', reason: out.code, detail, ended_at: now },
    });
    patchLaunchRun(project.id, {
      ...{ state: 'failed', ended_at: now, told_wait: null },
      notice: notice(
        run,
        `failed:${step.step}:${now}`,
        `The launch of ${project.name} stopped`,
        `${label}: ${reasonText(out.code)}${detail ? ` ${detail.slice(0, 600)}` : ''} An Admin or Owner can retry it.`,
      ),
    });
    changed(project.id);
  }

  /** Tell the owner of something nobody else tells them of, once it has lasted. */
  function tellOfWait(
    project: Project,
    run: LaunchRunRow,
    out: Extract<Outcome, { kind: 'wait' }>,
    since: number,
  ): void {
    const { tell, text } = launchWait(out.code);
    const what = `${run.step}:${out.code}:${out.about ?? ''}`;
    if (!tell || run.told_wait === what || deps.now() - since < LAUNCH_TELL_AFTER_MS) return;
    patchLaunchRun(project.id, {
      told_wait: what,
      notice: notice(
        run,
        `wait:${what}:${since}`,
        `The launch of ${project.name} is waiting`,
        `${LAUNCH_STEP_LABELS[run.step]}: ${text}${out.detail ? ` ${out.detail}` : ''}`,
      ),
    });
  }

  /**
   * The first deploy is verified: from here on a merge deploys. Everything in it can be
   * repeated, and the launch is only over at its end.
   */
  async function finish(run: LaunchRunRow, project: Project): Promise<void> {
    const tip = await defaultBranchCommit(project);
    if (!launchIsHere(deps, project) || getLaunchRun(project.id)?.state === 'done') return;
    if (tip?.branch) deps.platform.startMergeDeploys(project, tip.branch);
    // Merged after the deploy was asked for, when no merge deployed yet.
    if (tip && !deps.platform.isLive(project.id, tip.headSha)) {
      deps.platform.requestDeploy(project, { sha: tip.headSha, branch: tip.branch });
    }
    const url = deps.platform.publicUrl(project.id);
    patchLaunchRun(project.id, {
      ...{ state: 'done', ended_at: deps.now(), told_wait: null },
      notice: notice(
        run,
        'live',
        `${project.name} is live`,
        url ? `Its first version answers at ${url}` : 'Its first version is live.',
      ),
    });
    console.log(`[launch] ${project.id}: live`);
    changed(project.id);
  }

  async function advance(projectId: string): Promise<void> {
    const { db } = currentDbHandle();
    // Each round finishes a step, so there are never more.
    for (let i = 0; i <= LAUNCH_STEPS.length; i++) {
      const run = getLaunchRun(projectId);
      const project = deps.findProject(projectId);
      if (!project?.autonomy || !launchIsHere(deps, project)) return;
      if (!run || run.state === 'failed' || run.state === 'done') return;
      const last = getLaunchStep(projectId, 'verify');
      if (last.state === 'done') return finish(run, project);
      countTime(run, project, db.name);
      const ctx = contextOf(run, project);
      let out: Outcome;
      try {
        out = project.autonomy.enabled ? await lookAt(ctx) : wait('autonomy_off');
      } catch (err) {
        if (err instanceof LaunchInterrupted) return;
        console.error(`[launch] ${projectId}: ${run.step} could not be looked at:`, err);
        const message = err instanceof Error ? err.message : String(err);
        out = {
          ...{ kind: 'fail', code: 'internal_error', detail: message },
          evidence: `error:${deps.now()}`,
        };
      }
      // Another organization became active, or the project was deleted, while it waited.
      if (!launchIsHere(deps, project)) return;
      const now = getLaunchRun(projectId);
      if (now?.id !== run.id || now.step !== run.step || now.state === 'failed') return;
      let goOn = false;
      db.transaction(() => (goOn = apply(now, ctx.step, out)))();
      if (!goOn) return deliver(getLaunchRun(projectId)!);
      changed(projectId);
    }
  }

  /** Into the inbox of the person automatic work runs as. Tried until it is there. */
  async function deliver(run: LaunchRunRow): Promise<void> {
    const project = deps.findProject(run.project_id);
    if (!run.notice || !project || !launchIsHere(deps, project)) return;
    const { key, title, body } = JSON.parse(run.notice) as LaunchNotice;
    const owner = project.autonomy?.ownerUserId;
    const to = owner ? [owner] : deps.projectViewers(project.id);
    const has = new Set(listUserIdsBySourceKey(key));
    const waiting = to.filter((id) => !has.has(id));
    if (waiting.length > 0) {
      const { settled } = await deps.notify({
        ...{ type: LAUNCH_RUN_EVENT, projectId: project.id, title, message: body },
        ...{ sourceKey: key, notifyUserIds: waiting },
      });
      if (!waiting.every((id) => settled.includes(id))) return;
    }
    if (getLaunchRun(project.id)?.notice !== run.notice) return;
    patchLaunchRun(project.id, { notice: null });
  }

  const working = new Set<string>();
  const again = new Set<string>();

  async function look(run: LaunchRunRow): Promise<void> {
    const key = `${currentDbHandle().db.name}:${run.project_id}`;
    if (working.has(key)) return void again.add(key);
    working.add(key);
    try {
      do {
        again.delete(key);
        const now = getLaunchRun(run.project_id);
        if (now?.notice) await deliver(now);
        await advance(run.project_id);
        const after = getLaunchRun(run.project_id);
        if (after?.notice) await deliver(after);
      } while (again.has(key));
    } catch (err) {
      console.error(`[launch] ${run.project_id}:`, err);
    } finally {
      working.delete(key);
    }
  }

  return {
    /** Look at every launch once. Never rejects. */
    async tick(): Promise<void> {
      await Promise.all(listOpenLaunchRuns().map((run) => stayInOrg(() => look(run))));
    },
  };
}

/** Begin again at an earlier step, whose links are of the attempt that failed. */
function goBack(
  projectId: string,
  from: LaunchStepId,
  to: LaunchStepId,
  patch: Partial<LaunchStepRow>,
): void {
  const { deployment_id: counted } = getLaunchStep(projectId, from);
  patchLaunchStep(projectId, from, { state: 'pending', ended_at: null });
  patchLaunchStep(projectId, to, {
    ...{ state: 'running', ended_at: null, deployment_id: null, data: '{}', counted, attempts: 0 },
    active_ms: 0,
    ...patch,
  });
  patchLaunchRun(projectId, { step: to, state: 'running' });
}

export type RetryResult =
  | { ok: true }
  | { ok: false; reason: 'no_run' }
  | { ok: false; reason: 'not_failed'; state: LaunchRunRow['state'] };

/** Take up a launch that failed, at the step it failed at. What was finished stays so. */
export function retryLaunchRun(
  projectId: string,
  now = Date.now(),
  platform: Pick<LaunchPlatform, 'readDatabase'> = launchPlatform,
): RetryResult {
  const { db } = currentDbHandle();
  return db.transaction((): RetryResult => {
    const run = getLaunchRun(projectId);
    if (!run) return { ok: false, reason: 'no_run' };
    if (run.state !== 'failed') return { ok: false, reason: 'not_failed', state: run.state };
    const fresh = {
      ...{ state: 'running' as const, attempts: 0, retry_at: 0, reason: null, reason_at: null },
      ...{ started_at: now, ended_at: null, active_ms: 0 },
    };
    patchLaunchStep(projectId, run.step, fresh);
    if (run.step === 'production') {
      const { failures } = platform.readDatabase(projectId);
      patchLaunchStep(projectId, 'production', { data: databaseStepData(failures) });
    }
    patchLaunchRun(projectId, { state: 'running', ended_at: null, notice: null });
    // A version that did not stay healthy is not checked again but deployed again.
    if (run.step === 'verify') goBack(projectId, 'verify', 'deploy', fresh);
    return { ok: true };
  })();
}

const iso = (at: number | null): string | null => (at === null ? null : new Date(at).toISOString());

/** What the API shows, or null for a project without a launch. */
export function launchRunWire(
  projectId: string,
  opts: { mayRetry: boolean; publicUrl?: (projectId: string) => string | null },
): LaunchRunWire | null {
  const run = getLaunchRun(projectId);
  if (!run) return null;
  const steps = listLaunchSteps(projectId).map((s) => {
    const reason: LaunchReason | null = s.reason && {
      ...{ code: s.reason, text: reasonText(s.reason), detail: s.detail },
    };
    const ofEpic = LAUNCH_STEPS.indexOf(s.step) <= LAUNCH_STEPS.indexOf('build');
    return {
      ...{ id: s.step, label: LAUNCH_STEP_LABELS[s.step], state: s.state },
      ...{ failedAttempts: s.attempts, reason: s.state === 'pending' ? null : reason },
      links: {
        sessionId: s.session_id,
        epicId: ofEpic && s.state !== 'pending' ? run.epic_id : null,
        deploymentId: s.deployment_id,
      },
      ...{ startedAt: iso(s.started_at), endedAt: iso(s.ended_at) },
    };
  });
  const row = getLaunchStep(projectId, run.step);
  const current = steps.find((s) => s.id === run.step)!;
  const code = row.reason as LaunchWaitCode | null;
  const open = run.state === 'running' || run.state === 'waiting';
  return {
    ...{ projectId, state: run.state, steps },
    waitingOn:
      open && code && code in LAUNCH_WAITS
        ? {
            ...{ step: run.step, from: launchWait(code).from, ...current.reason! },
            ...{ since: iso(row.reason_at ?? run.created_at)!, links: current.links },
            approvalId: openLaunchApproval(code, run.epic_id, row.deployment_id),
          }
        : null,
    epicId: run.epic_id,
    liveUrl: run.state === 'done' ? (opts.publicUrl ?? launchPlatform.publicUrl)(projectId) : null,
    canRetry: opts.mayRetry && run.state === 'failed',
    ...{ startedAt: iso(run.created_at)!, endedAt: iso(run.ended_at) },
  };
}

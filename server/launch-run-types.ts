/** What the steps of a launch and its runner (`launch-run.ts`) agree on. */
import type { LaunchRunRow, LaunchStepRow } from './launch-run-schema.js';
import type { startEpicAsAgent } from './epic-session-planning.js';
import type { UnattendedSetupDeps, startUnattendedSetup } from './unattended-setup.js';
import type { readSetupStatus } from './project-setup-status.js';
import type { LaunchPlatform } from './launch-run-platform.js';
import type { AgentSeedDeps } from './provisioning/lead-dev-agent.js';
import type { Project } from './types.js';
import type {
  LaunchActor,
  LaunchFailureCode,
  LaunchStepId,
  LaunchWaitCode,
} from '../shared/utils/launchRun.js';

export type LaunchRunDeps = UnattendedSetupDeps &
  AgentSeedDeps & {
    /** Whether a turn of this session is under way. */
    isSessionBusy: (sessionId: string) => boolean;
    /** Background work whose end starts the session's next turn. */
    willResume: (sessionId: string) => boolean;
    /** The notification fan-out. */
    notify: (event: Record<string, unknown>) => Promise<{ settled: string[] }>;
    /** Told instead of the owner on an install with no sign-in, where none is stored. */
    projectViewers: (projectId: string) => string[];
    now: () => number;
    /** What the steps use of other modules. */
    startSetup: typeof startUnattendedSetup;
    readSetupStatus: typeof readSetupStatus;
    startEpic: typeof startEpicAsAgent;
    platform: LaunchPlatform;
  };

export interface StepContext {
  deps: LaunchRunDeps;
  project: Project;
  run: LaunchRunRow;
  step: LaunchStepRow;
  /** Who the launch acts as. Null only on an install where nobody is known. */
  ownerUserId: string | null;
  now: number;
}

interface Links {
  sessionId?: string | null;
  deploymentId?: string | null;
}

/**
 * How a step stands.
 *
 *   - `wait`: something else has to happen first. `about` names what, when the owner is
 *     told of each separately, such as the session that waits for them. `limit`: how long
 *     it may take. A step never compares times itself: the runner does, and it leaves out
 *     the time the project was on hold or the Hub was down
 *   - `fail`: the attempt `evidence` names has failed. It is counted once, however often
 *     it is seen, and also while the project is on hold: something did go wrong. `final`: trying again by itself would change nothing. `back`: the next
 *     attempt begins at that earlier step
 */
export type Outcome =
  | { kind: 'done'; skipped?: boolean; links?: Links }
  | {
      kind: 'wait';
      code: LaunchWaitCode;
      detail?: string | null;
      about?: string;
      links?: Links;
      limit?: {
        /** Of `active_ms`, which begins at zero with each attempt. */
        ms: number;
        /** What it comes to then. Never asked while automatic work is held. */
        then: () => Outcome;
      };
    }
  | {
      kind: 'fail';
      code: LaunchFailureCode;
      detail: string | null;
      evidence: string;
      final?: boolean;
      back?: LaunchStepId;
      links?: Links;
      /** How many failed attempts it stands for, when several were seen at once. */
      count?: number;
      /** The step's private data from now on, stored together with the count. */
      data?: string;
    };

/** Something the step has to start. The gate for automatic work is asked first. */
export interface Act {
  kind: 'act';
  start: () => Outcome | Promise<Outcome>;
}

export interface LaunchStep {
  /**
   * Work out from what is stored how the step stands, and start nothing. It is asked
   * again and again, also after a restart, so it has to find what an earlier start left.
   */
  look: (ctx: StepContext) => Outcome | Act | Promise<Outcome | Act>;
}

export const done = (links?: Links, skipped = false): Outcome => ({
  kind: 'done',
  ...(skipped && { skipped }),
  ...(links && { links }),
});
export const wait = (
  code: LaunchWaitCode,
  more: Omit<Extract<Outcome, { kind: 'wait' }>, 'kind' | 'code'> = {},
): Outcome => ({ kind: 'wait', code, ...more });
export const fail = (
  code: LaunchFailureCode,
  evidence: string,
  detail: string | null = null,
  more: Omit<Extract<Outcome, { kind: 'fail' }>, 'kind' | 'code' | 'evidence' | 'detail'> = {},
): Outcome => ({ kind: 'fail', code, evidence, detail, ...more });
export const act = (start: Act['start']): Act => ({ kind: 'act', start });

export type { LaunchActor };

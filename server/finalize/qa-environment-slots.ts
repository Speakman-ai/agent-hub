/**
 * How many QA environments may exist at once, per project and on this Hub. An
 * environment counts from the moment it gets its slot until its teardown is
 * confirmed. Over a limit, environments wait first come, first served; one held
 * up by its own project's limit does not hold up other projects.
 *
 * PR environments have their own limits and are not counted.
 */
export const DEFAULT_QA_ENVIRONMENTS_PER_PROJECT = 5;
export const DEFAULT_QA_ENVIRONMENTS_PER_HUB = 20;
export const DEFAULT_QA_ENVIRONMENT_SLOT_WAIT_MINUTES = 30;

export interface QaEnvironmentLimits {
  perProject: number;
  perHub: number;
  /** Longest an environment waits for a slot before it counts as lost. */
  waitMs: number;
}

function positiveInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw?.trim() || NaN);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

export function resolveQaEnvironmentLimits(
  env: NodeJS.ProcessEnv = process.env,
): QaEnvironmentLimits {
  return {
    perProject: positiveInt(
      env.AGENT_HUB_QA_ENV_MAX_PER_PROJECT,
      DEFAULT_QA_ENVIRONMENTS_PER_PROJECT,
    ),
    perHub: positiveInt(env.AGENT_HUB_QA_ENV_MAX_TOTAL, DEFAULT_QA_ENVIRONMENTS_PER_HUB),
    waitMs:
      positiveInt(
        env.AGENT_HUB_QA_ENV_SLOT_WAIT_MINUTES,
        DEFAULT_QA_ENVIRONMENT_SLOT_WAIT_MINUTES,
      ) * 60_000,
  };
}

/** A project of one org; ids are only unique within an org. */
export interface QaEnvironmentSlotOwner {
  orgId: string;
  projectId: string;
}

interface Waiting extends QaEnvironmentSlotOwner {
  id: string;
  /** Take the slot: must record the environment as launched before returning. */
  admit: () => void;
  /** `reason` is a sentence for a person. */
  wait: (reason: string) => void;
}

export interface QaEnvironmentSlots {
  /** Ask for a slot. Calls `admit` or `wait` before returning, and `admit` later at most once. */
  request(entry: Waiting): void;
  /** Leave the queue. */
  cancel(id: string): void;
  /** Give out slots that became free. */
  pump(): void;
  limits(): QaEnvironmentLimits;
}

export function createQaEnvironmentSlots(deps: {
  /** Everything that holds a slot now, in every org. */
  live: () => QaEnvironmentSlotOwner[];
  limits?: () => QaEnvironmentLimits;
}): QaEnvironmentSlots {
  const limits = deps.limits ?? resolveQaEnvironmentLimits;
  let queue: Waiting[] = [];

  function refusal(entry: Waiting): string | null {
    const { perProject, perHub } = limits();
    const live = deps.live();
    const own = live.filter((o) => o.orgId === entry.orgId && o.projectId === entry.projectId);
    if (own.length >= perProject) {
      return `Waiting for a QA environment slot: this project already has ${own.length} of at most ${perProject}.`;
    }
    if (live.length >= perHub) {
      return `Waiting for a QA environment slot: Agent Hub already has ${live.length} of at most ${perHub}.`;
    }
    return null;
  }

  function pump(): void {
    for (const entry of [...queue]) {
      if (!queue.includes(entry)) continue;
      const reason = refusal(entry);
      if (reason) {
        entry.wait(reason);
      } else {
        queue = queue.filter((e) => e !== entry);
        entry.admit();
      }
    }
  }

  return {
    request(entry) {
      queue.push(entry);
      pump();
    },
    cancel(id) {
      queue = queue.filter((e) => e.id !== id);
    },
    pump,
    limits,
  };
}

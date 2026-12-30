/**
 * The self-running option of a project, and the one gate for work that starts
 * with no person behind it.
 *
 * Every such start asks {@link automaticWorkRefusal}. A limit adds its own
 * reason with {@link registerAutomaticWorkCheck} from its own file. A project
 * without `autonomy`, or with it turned off, is never refused anything.
 */
import { z } from './openapi/registry.js';
import {
  AUTONOMY_LEVELS,
  AUTONOMY_PAUSE_REASON_MAX,
  DEFAULT_AUTONOMY_LEVEL,
  PROJECT_PAUSED,
  type ProjectAutonomy,
} from '../shared/utils/projectAutonomy.js';
import type { Project } from './types.js';

/** What is about to start. Open, so another module can name its own kind. */
export type AutomaticWorkKind =
  | 'epic'
  | 'background_agent'
  | 'deploy'
  | 'fix_session'
  | 'docs'
  | (string & {});

/** What a check may need to know beyond the project and the kind of work. */
export interface AutomaticWorkContext {
  /** The epic whose cards are about to be dispatched. */
  epicId?: string;
}

/** Why this work may not start now, as a stable snake_case name, or null. */
export type AutomaticWorkCheck = (
  project: Project,
  kind: AutomaticWorkKind,
  context: AutomaticWorkContext,
) => string | null;

const checks = new Map<string, AutomaticWorkCheck>();

/**
 * Add a reason to refuse automatic work. Asked only for projects with the
 * option on, after the pause, in registration order. The same name replaces.
 * Returns a function that removes the check.
 */
export function registerAutomaticWorkCheck(name: string, check: AutomaticWorkCheck): () => void {
  checks.set(name, check);
  return () => {
    if (checks.get(name) === check) checks.delete(name);
  };
}

function refusalOf(
  project: Project,
  kind: AutomaticWorkKind,
  context: AutomaticWorkContext,
): string | null {
  if (project.autonomy?.paused) return PROJECT_PAUSED;
  for (const [name, check] of checks) {
    try {
      const reason = check(project, kind, context);
      if (reason) return reason;
    } catch (err) {
      // These are limits: one that cannot be read holds the work.
      console.error(`[autonomy] check ${name} failed for ${project.id}:`, err);
      return `${name}_check_failed`;
    }
  }
  return null;
}

/** Last reason logged per project, kind and subject. */
const logged = new Map<string, string>();

/**
 * Why work that no person asked for may not start on this project now, or null
 * when it may. `subject` names the epic, agent or deploy in the log. A refusal
 * is logged when it starts or its reason changes, not each time it is asked.
 */
export function automaticWorkRefusal(
  project: Project,
  kind: AutomaticWorkKind,
  subject = '',
  context: AutomaticWorkContext = {},
): string | null {
  if (!project.autonomy?.enabled) return null;
  const reason = refusalOf(project, kind, context);
  const key = JSON.stringify([project.id, kind, subject]);
  if (!reason) {
    logged.delete(key);
  } else if (logged.get(key) !== reason) {
    logged.set(key, reason);
    console.log(
      `[autonomy] ${project.id}: ${kind}${subject ? ` (${subject})` : ''} not started: ${reason}`,
    );
  }
  return reason;
}

/**
 * Who work that no person asked for runs as on this project. Null when the
 * option is absent or off, or was chosen on an install with no sign-in: the
 * caller then picks the owner it would pick without the option. The gate
 * refuses the work when this person is gone (`project-autonomy-owner.ts`), so
 * ask {@link automaticWorkRefusal} first.
 */
export function automaticWorkOwner(project: Project): string | null {
  return project.autonomy?.enabled ? project.autonomy.ownerUserId : null;
}

function forgetLogged(projectId: string): void {
  for (const key of logged.keys()) {
    if ((JSON.parse(key) as string[])[0] === projectId) logged.delete(key);
  }
}

// Writes

export const AutonomyCreateSchema = z
  .object({
    enabled: z.boolean().optional().openapi({
      description: 'False is the same as leaving `autonomy` out. Default true.',
    }),
    level: z
      .enum(AUTONOMY_LEVELS)
      .optional()
      .openapi({
        description: `\`supervised\`: a person approves each plan before it runs. \`self_running\`: agents start work themselves inside the limits. Default \`${DEFAULT_AUTONOMY_LEVEL}\`.`,
      }),
  })
  .strict();

export const AutonomyPatchSchema = z
  .object({
    enabled: z.boolean().optional(),
    level: z.enum(AUTONOMY_LEVELS).optional(),
  })
  .strict();

export const AutonomyPauseSchema = z.object({
  reason: z.string().trim().max(AUTONOMY_PAUSE_REASON_MAX).optional(),
});

/** The stored value for a new project, or null when the option was not chosen. */
export function autonomyForNewProject(
  option: z.infer<typeof AutonomyCreateSchema> | null | undefined,
  ownerUserId: string | null,
): ProjectAutonomy | null {
  if (!option || option.enabled === false) return null;
  return {
    enabled: true,
    level: option.level ?? DEFAULT_AUTONOMY_LEVEL,
    ownerUserId,
    paused: false,
    pausedReason: null,
    pausedAt: null,
  };
}

/** Turning the option off keeps a pause, so turning it back on starts nothing by surprise. */
export function patchedAutonomy(
  current: ProjectAutonomy,
  patch: z.infer<typeof AutonomyPatchSchema>,
): ProjectAutonomy {
  return {
    ...current,
    enabled: patch.enabled ?? current.enabled,
    level: patch.level ?? current.level,
  };
}

/** Pausing again keeps the first pause's time, and its reason unless a new one is given. */
export function pausedAutonomy(
  current: ProjectAutonomy,
  reason: string | null,
  now: Date = new Date(),
): ProjectAutonomy {
  return {
    ...current,
    paused: true,
    pausedReason: reason || (current.paused ? current.pausedReason : null),
    pausedAt: current.paused ? current.pausedAt : now.toISOString(),
  };
}

export function resumedAutonomy(project: Project, current: ProjectAutonomy): ProjectAutonomy {
  // The next pause is a new one, even if nothing was tried in between.
  forgetLogged(project.id);
  return { ...current, paused: false, pausedReason: null, pausedAt: null };
}

/** Test seam. */
export function __resetAutomaticWorkLog(): void {
  logged.clear();
}

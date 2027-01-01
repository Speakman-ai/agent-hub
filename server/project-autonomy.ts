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
  type ModelSpendCaps,
  type ProjectAutonomy,
  type TotalSpendCap,
} from '../shared/utils/projectAutonomy.js';
import {
  PRODUCT_OWNER_LIMITS,
  PRODUCT_OWNER_SETTING_KEYS,
  type ProductOwnerSettingKey,
} from '../shared/utils/productOwner.js';
import { defaultAlwaysAsk, getAlwaysAskKind, withAlwaysAsk } from './always-ask-kinds.js';
import { askAboutOutreachAgain } from './outreach-ask.js';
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

/** What a person should know about a reason this check gave, in full sentences. */
export type AutomaticWorkExplanation = (project: Project, reason: string) => string | null;

const checks = new Map<
  string,
  { check: AutomaticWorkCheck; explain?: AutomaticWorkExplanation | undefined }
>();

/**
 * Add a reason to refuse automatic work. Asked only for projects with the
 * option on, after the pause, in registration order. The same name replaces.
 * Returns a function that removes the check.
 */
export function registerAutomaticWorkCheck(
  name: string,
  check: AutomaticWorkCheck,
  explain?: AutomaticWorkExplanation,
): () => void {
  const entry = { check, explain };
  checks.set(name, entry);
  return () => {
    if (checks.get(name) === entry) checks.delete(name);
  };
}

/** The explanation of a reason {@link automaticWorkRefusal} gave, when its check has one. */
export function automaticWorkRefusalDetail(project: Project, reason: string): string | null {
  for (const [name, { explain }] of checks) {
    try {
      const detail = explain?.(project, reason);
      if (detail) return detail;
    } catch (err) {
      console.error(`[autonomy] explaining ${name} failed for ${project.id}:`, err);
    }
  }
  return null;
}

function refusalOf(
  project: Project,
  kind: AutomaticWorkKind,
  context: AutomaticWorkContext,
): string | null {
  if (project.autonomy?.paused) return PROJECT_PAUSED;
  for (const [name, { check }] of checks) {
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

/** What a person is shown while no automatic work can start on the project. */
export interface AutomaticWorkStop {
  /** The name {@link automaticWorkRefusal} gives. */
  reason: string;
  /** In full sentences, when the check that gave it can explain it. */
  detail: string | null;
}

/**
 * What holds all of the project's automatic work now, for a page to show. Null
 * while work may start or the option is off. A limit on one epic is not here.
 * Unlike {@link automaticWorkRefusal} it logs nothing.
 */
export function automaticWorkStop(project: Project): AutomaticWorkStop | null {
  if (!project.autonomy?.enabled) return null;
  const reason = refusalOf(project, 'status', {});
  return reason ? { reason, detail: automaticWorkRefusalDetail(project, reason) } : null;
}

/**
 * Everything that holds the project's automatic work now, also what is hidden behind
 * the reason {@link automaticWorkStop} gives. Empty while the option is off.
 */
export function automaticWorkHolds(project: Project): AutomaticWorkStop[] {
  if (!project.autonomy?.enabled) return [];
  const reasons = [...checks].flatMap(([name, { check }]) => {
    try {
      return check(project, 'status', {}) ?? [];
    } catch {
      return `${name}_check_failed`;
    }
  });
  return [...(project.autonomy.paused ? [PROJECT_PAUSED] : []), ...reasons].map((reason) => ({
    reason,
    detail: automaticWorkRefusalDetail(project, reason),
  }));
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
    const detail = automaticWorkRefusalDetail(project, reason);
    console.log(
      `[autonomy] ${project.id}: ${kind}${subject ? ` (${subject})` : ''} not started: ${reason}${detail ? `. ${detail}` : ''}`,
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

const capUsd = (window: string) =>
  z
    .number()
    .positive()
    .nullable()
    .optional()
    .openapi({ description: `USD per ${window}. Null: no cap for it.` });

const ModelSpendInputSchema = z
  .object({ dailyUsd: capUsd('UTC day'), monthlyUsd: capUsd('UTC calendar month') })
  .strict();

const TotalSpendInputSchema = z.object({ monthlyUsd: capUsd('UTC calendar month') }).strict();

const TOTAL_SPEND_DESCRIPTION =
  'Model spend plus estimated hosting and database cost at which automatic work stops until the UTC month ends. The live app keeps running. Optional, also for `self_running`, and no substitute for `modelSpend`.';

const CAP_REQUIRED = '`self_running` needs at least one of the two.';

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
    modelSpend: ModelSpendInputSchema.nullable()
      .optional()
      .openapi({
        description: `Model spend at which automatic work stops until the window ends. ${CAP_REQUIRED}`,
      }),
    totalSpend: TotalSpendInputSchema.nullable()
      .optional()
      .openapi({ description: TOTAL_SPEND_DESCRIPTION }),
  })
  .strict();

export const ProductOwnerSettingsSchema = z
  .object(
    Object.fromEntries(
      PRODUCT_OWNER_SETTING_KEYS.map((key) => {
        const { min, max, default: fallback, label, hint } = PRODUCT_OWNER_LIMITS[key];
        const description = `${label}. ${hint} Default ${fallback}.`;
        return [key, z.number().int().min(min).max(max).optional().openapi({ description })];
      }),
    ) as Record<ProductOwnerSettingKey, z.ZodOptional<z.ZodNumber>>,
  )
  .strict();

export const AutonomyPatchSchema = z
  .object({
    enabled: z.boolean().optional(),
    level: z.enum(AUTONOMY_LEVELS).optional(),
    modelSpend: ModelSpendInputSchema.nullable()
      .optional()
      .openapi({
        description: `Model spend at which automatic work stops until the window ends. A cap left out stays, null removes it. ${CAP_REQUIRED}`,
      }),
    totalSpend: TotalSpendInputSchema.nullable()
      .optional()
      .openapi({ description: `${TOTAL_SPEND_DESCRIPTION} Null removes it.` }),
    alwaysAsk: z
      .array(z.string().refine((kind) => getAlwaysAskKind(kind) !== null, 'unknown kind of action'))
      .optional()
      .openapi({
        description:
          'The kinds of action that always wait for a person, replacing the list. `GET /api/projects/{projectId}/autonomy/always-ask` lists every kind.',
      }),
    productOwner: ProductOwnerSettingsSchema.optional().openapi({
      description: 'What bounds the product owner. A value that is left out stays.',
    }),
  })
  .strict();

/**
 * Whether a patch can give agents more room than they have. Anything not known
 * to take room away counts, so a limit added to the patch later does too.
 */
export function patchMayLoosen(patch: z.infer<typeof AutonomyPatchSchema>): boolean {
  const { enabled, level, ...rest } = patch;
  return (
    enabled === false ||
    level === 'self_running' ||
    Object.values(rest).some((value) => value !== undefined)
  );
}

export const AutonomyTakeOverSchema = z
  .object({
    ownerUserId: z.string().optional().openapi({
      description: 'Not needed. Anyone but the caller is refused.',
    }),
  })
  .strict();

export const AutonomyPauseSchema = z.object({
  reason: z.string().trim().max(AUTONOMY_PAUSE_REASON_MAX).optional(),
});

function mergedCaps(
  current: ModelSpendCaps | undefined,
  input: z.infer<typeof ModelSpendInputSchema> | null | undefined,
): Pick<ProjectAutonomy, 'modelSpend'> {
  if (input === undefined) return current ? { modelSpend: current } : {};
  const next = { dailyUsd: null, monthlyUsd: null, ...(input && current), ...input };
  return { modelSpend: next };
}

function mergedTotalCap(
  current: TotalSpendCap | undefined,
  input: z.infer<typeof TotalSpendInputSchema> | null | undefined,
): Pick<ProjectAutonomy, 'totalSpend'> {
  if (input === undefined) return current ? { totalSpend: current } : {};
  return { totalSpend: { monthlyUsd: null, ...(input && current), ...input } };
}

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
    ...mergedCaps(undefined, option.modelSpend),
    ...mergedTotalCap(undefined, option.totalSpend),
    alwaysAsk: defaultAlwaysAsk(),
  };
}

/** Turning the option off keeps a pause, so turning it back on starts nothing by surprise. */
export function patchedAutonomy(
  current: ProjectAutonomy,
  patch: z.infer<typeof AutonomyPatchSchema>,
): ProjectAutonomy {
  const next = {
    ...current,
    enabled: patch.enabled ?? current.enabled,
    level: patch.level ?? current.level,
    ...mergedCaps(current.modelSpend, patch.modelSpend),
    ...mergedTotalCap(current.totalSpend, patch.totalSpend),
    ...(patch.productOwner && {
      productOwner: { ...current.productOwner, ...patch.productOwner },
    }),
  };
  return patch.alwaysAsk ? withAlwaysAsk(next, patch.alwaysAsk) : next;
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

/** `userId` becomes the person automatic work runs as and reports to. */
export function takenOverAutonomy(
  current: ProjectAutonomy,
  userId: string,
  now: Date = new Date(),
): ProjectAutonomy {
  const change = { fromUserId: current.ownerUserId, toUserId: userId, at: now.toISOString() };
  return askAboutOutreachAgain({
    ...current,
    ownerUserId: userId,
    ownerChanges: [...(current.ownerChanges ?? []), change],
  });
}

/** Test seam. */
export function __resetAutomaticWorkLog(): void {
  logged.clear();
}

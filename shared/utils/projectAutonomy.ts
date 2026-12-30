/**
 * The self-running option of a project (`Project.autonomy`), shared by the
 * server (`server/project-autonomy.ts`) and the clients.
 *
 * Only project creation writes the field. A project without it never shows the
 * option, and the server refuses to add it later.
 */

/**
 * `supervised`: agents may plan, and a person approves each plan before it runs.
 * `self_running`: agents start work themselves, inside the project's limits.
 */
export const AUTONOMY_LEVELS = ['supervised', 'self_running'] as const;

export type AutonomyLevel = (typeof AUTONOMY_LEVELS)[number];

export const DEFAULT_AUTONOMY_LEVEL: AutonomyLevel = 'supervised';

/** What a project's model runs may cost before automatic work stops. Null: no cap. */
export interface ModelSpendCaps {
  /** USD per UTC day. */
  dailyUsd: number | null;
  /** USD per UTC calendar month. */
  monthlyUsd: number | null;
}

/** A person took over as the one automatic work runs as. */
export interface AutonomyOwnerChange {
  fromUserId: string | null;
  toUserId: string;
  /** ISO time. */
  at: string;
}

export interface ProjectAutonomy {
  /** Off means the project works like one created without the option. */
  enabled: boolean;
  level: AutonomyLevel;
  /** The person automatic work runs as and reports to. Null on installs with no sign-in. */
  ownerUserId: string | null;
  paused: boolean;
  pausedReason: string | null;
  /** ISO time of the pause. */
  pausedAt: string | null;
  /** Absent: no cap was ever set. `self_running` cannot be chosen without one. */
  modelSpend?: ModelSpendCaps;
  /**
   * Kinds of action that always wait for a person (`server/always-ask-kinds.ts`).
   * Absent means every default kind.
   */
  alwaysAsk?: string[];
  /**
   * Kinds a person took off the list. A default kind in neither list is one the
   * Hub learned later, and is asked about.
   */
  alwaysAskRemoved?: string[];
  /** Every takeover, oldest first. Absent: the project still has its first owner. */
  ownerChanges?: AutonomyOwnerChange[];
}

/** Fields a person may change after creation. Pausing has its own routes. */
export const AUTONOMY_EDITABLE_FIELDS = [
  'enabled',
  'level',
  'modelSpend',
  'alwaysAsk',
] as const satisfies ReadonlyArray<keyof ProjectAutonomy>;

/** Error codes of the autonomy writes. */
export const AUTONOMY_ERROR = {
  onlyAtCreation: 'autonomy_only_at_creation',
  off: 'autonomy_off',
  requiresPerson: 'autonomy_requires_person',
  requiresAdmin: 'autonomy_requires_admin',
  spendCapRequired: 'autonomy_model_spend_cap_required',
  ownerSelfOnly: 'autonomy_owner_self_only',
} as const;

/** The refusal a paused project gives automatic work. */
export const PROJECT_PAUSED = 'project_paused';

/** `pausedReason` of a project the Hub paused after a bad deploy it could not undo. */
export const DEPLOY_UNHEALTHY = 'deploy_unhealthy';

/** The refusal while the person automatic work runs as has no account on this Hub. */
export const AUTONOMY_OWNER_MISSING = 'autonomy_owner_missing';

/** The refusal while that person can no longer open the project. */
export const AUTONOMY_OWNER_NO_ACCESS = 'autonomy_owner_no_access';

export type AutonomyOwnerProblem = typeof AUTONOMY_OWNER_MISSING | typeof AUTONOMY_OWNER_NO_ACCESS;

/** The refusal a project over its model spend cap gives automatic work. */
export const MODEL_SPEND_CAP = 'model_spend_cap';

export function hasModelSpendCap(autonomy: Pick<ProjectAutonomy, 'modelSpend'>): boolean {
  return autonomy.modelSpend?.dailyUsd != null || autonomy.modelSpend?.monthlyUsd != null;
}

export const AUTONOMY_PAUSE_REASON_MAX = 500;

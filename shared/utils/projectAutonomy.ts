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
}

/** Fields a person may change after creation. Pausing has its own routes. */
export const AUTONOMY_EDITABLE_FIELDS = ['enabled', 'level'] as const satisfies ReadonlyArray<
  keyof ProjectAutonomy
>;

/** Error codes of the autonomy writes. */
export const AUTONOMY_ERROR = {
  onlyAtCreation: 'autonomy_only_at_creation',
  off: 'autonomy_off',
  requiresPerson: 'autonomy_requires_person',
  requiresAdmin: 'autonomy_requires_admin',
} as const;

/** The refusal a paused project gives automatic work. */
export const PROJECT_PAUSED = 'project_paused';

export const AUTONOMY_PAUSE_REASON_MAX = 500;

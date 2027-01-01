/**
 * Session mode — the user-selectable "what is this session for" dimension that
 * sits alongside `ask_mode` and `finalize_automation`.
 *
 * Background: Agent Hub's chat-mode controls historically meant two things:
 *   - `ask_mode` (read-only / plan) vs. normal build, and
 *   - the Finalize automation level (manual / review / push / merge).
 *
 * Introduces a first-class **session mode** so "Design" can fold
 * into the same picker as the other modes instead of living in the standalone
 * Design Studio subsystem (separate `designs` table + `design:<id>` pseudo
 * sessions). A session in `design` mode runs in its own worktree, loads the
 * `design` skill, and produces the same HTML/CSS/JS artifacts the standalone
 * studio did — only now the artifacts live in the session worktree, so flipping
 * back to `chat` mode hands them to the build flow for free (same checkout).
 *
 * Scope of THIS module: the canonical value list, validation/normalization, and
 * a derived "is design behavior active" predicate. Spawn wiring (skill + system
 * prompt), the canvas pane, mobile/Electron parity, and the Design Studio
 * migration are tracked as separate follow-up cards — see the architecture spec
 * `design-mode-fold-into-session-mode-picker`.
 *
 * Storage: `sessions.session_mode TEXT NOT NULL DEFAULT 'chat'`. Pure
 * functions only here so they unit-test without a DB.
 */

import { SESSION_MODE_LABELS } from '../shared/utils/sessionLabels.js';
import {
  finalizeAutomationLabel,
  parseFinalizeAutomation,
  resolveSessionFinalizeAutomation,
} from './finalize/automation.js';

/** Canonical, ordered list of session modes. Order is display order. */
export const SESSION_MODES = [
  'chat',
  'design',
  'scoping',
  'skill-builder',
  'consult',
  'orchestrate',
  'hub',
  'qa',
  'no-guardrails',
] as const;

export type SessionMode = (typeof SESSION_MODES)[number];

/** Mode assumed for legacy rows, missing values, and anything unrecognized. */
export const DEFAULT_SESSION_MODE: SessionMode = 'chat';

/** Narrowing type guard: true iff `value` is exactly one of SESSION_MODES. */
export function isSessionMode(value: unknown): value is SessionMode {
  return typeof value === 'string' && (SESSION_MODES as readonly string[]).includes(value);
}

/**
 * Coerce arbitrary input to a valid SessionMode. NULL / undefined / unknown
 * strings collapse to DEFAULT_SESSION_MODE so callers never have to special-case
 * legacy rows (the column was added with a DEFAULT 'chat', but row objects read
 * before the migration ran — or from other code paths — may carry null/absent).
 */
export function normalizeSessionMode(value: unknown): SessionMode {
  return isSessionMode(value) ? value : DEFAULT_SESSION_MODE;
}

/**
 * Whether design-mode behavior (design skill load, artifact canvas) should be
 * active for a session row. Accepts the raw row shape so callers can pass a
 * `SessionRow` directly without threading the column out.
 */
export function isDesignModeActive(
  session: { session_mode?: string | null } | null | undefined,
): boolean {
  return normalizeSessionMode(session?.session_mode) === 'design';
}

/**
 * Whether scoping-mode behavior (kanban flowchart panel, phase/ticket planning)
 * should be active for a session row.
 */
export function isScopingModeActive(
  session: { session_mode?: string | null } | null | undefined,
): boolean {
  return normalizeSessionMode(session?.session_mode) === 'scoping';
}

/**
 * Whether skill-builder mode (conversational skill authoring) should be active.
 * Replaces the legacy per-project Skill Builder agent — same coach behavior,
 * folded into the session mode picker on any dev agent.
 */
export function isSkillBuilderModeActive(
  session: { session_mode?: string | null } | null | undefined,
): boolean {
  return normalizeSessionMode(session?.session_mode) === 'skill-builder';
}

/**
 * Modes that share chat's ship / Finalize surface (Build → Auto Merge allowed;
 * entering them must not clear finalize automation). No Guardrails keeps Finalize
 * available on top of letting the agent push directly.
 */
export function isShippingCompatibleSessionMode(
  mode: SessionMode | string | null | undefined,
): boolean {
  const normalized = normalizeSessionMode(mode);
  return normalized === 'chat' || normalized === 'no-guardrails';
}

/**
 * Whether consult-mode behavior (Hub-only Q&A + project mutations, no code ship)
 * should be active. Available on dev and workflow projects; code ship and
 * Finalize are blocked while consult behavior is active.
 */
export function isConsultModeActive(
  session: { session_mode?: string | null } | null | undefined,
): boolean {
  return normalizeSessionMode(session?.session_mode) === 'consult';
}

/**
 * Orchestrate mode: one parent chat that starts other Hub sessions.
 * Non-shipping, like Consult — implementation happens in the spawned sessions.
 */
export function isOrchestrateModeActive(
  session: { session_mode?: string | null } | null | undefined,
): boolean {
  return normalizeSessionMode(session?.session_mode) === 'orchestrate';
}

/**
 * Epic mode with planning off: this chat stays in Epic mode and manages the
 * epic. It is not Orchestrate. Workers, Auto start, and the rail still hang
 * off it, and the prompt tells the agent it is the epic manager.
 */
export function isEpicRunningSession(
  session: { session_mode?: string | null; epic_planning?: number | null } | null | undefined,
): boolean {
  // Null means the session never turned planning off, so it is still planning.
  return isScopingModeActive(session) && session?.epic_planning === 0;
}

/** A chat that starts worker sessions: Orchestrate, or Epic mode with planning off. */
export function sessionHostsSpawnedWorkers(
  session: { session_mode?: string | null; epic_planning?: number | null } | null | undefined,
): boolean {
  return isOrchestrateModeActive(session) || isEpicRunningSession(session);
}

/**
 * Parent id to stamp on a session created from this chat, or null when the
 * caller is not an Orchestrate session. Workers stay full Hub sessions; the
 * column only hides them from the left session list.
 */
export function orchestrateSpawnParentId(
  parent:
    | { id?: string | null; session_mode?: string | null; epic_planning?: number | null }
    | null
    | undefined,
): string | null {
  const id = parent?.id?.trim();
  if (!id || !sessionHostsSpawnedWorkers(parent)) return null;
  return id;
}

/**
 * Why an Epic mode session may not start another session yet, or null when it
 * may. Epic mode scopes work into an epic first; a forward card from a session
 * with no linked epic would start build work that belongs to no epic. Spike
 * and Decide-for-me sessions resolve one spec item and never own an epic.
 */
export function epicModeDispatchError(
  session:
    | {
        session_mode?: string | null;
        linked_epic_id?: string | null;
        linked_spec_item_id?: string | null;
        spike_card_id?: string | null;
      }
    | null
    | undefined,
): { status: 409; error: string; code: 'epic_required' } | null {
  if (!isScopingModeActive(session)) return null;
  if (session?.linked_epic_id || session?.linked_spec_item_id || session?.spike_card_id) {
    return null;
  }
  return {
    status: 409,
    error:
      'This Epic mode session has no epic yet. Create the epic and its tickets before starting sessions from it.',
    code: 'epic_required',
  };
}

/**
 * Why a worker may not be linked under this Orchestrate parent, or null when
 * it may. The parent must be live and owned by the user the worker will run as,
 * so one user cannot hide a session under another user's rail.
 */
export function orchestrateParentLinkError(
  parent: { owner_user_id?: string | null; deleted_at?: string | null },
  ownerUserId: string | null,
): { status: 403 | 409; error: string; code: string } | null {
  if (parent.deleted_at) {
    return {
      status: 409,
      error: 'The Orchestrate session is archived',
      code: 'parent_session_archived',
    };
  }
  const parentOwner = parent.owner_user_id?.trim() || null;
  if (parentOwner !== ownerUserId) {
    return {
      status: 403,
      error: 'You do not own the Orchestrate session',
      code: 'parent_session_forbidden',
    };
  }
  return null;
}

/**
 * Whether Hub-assistant mode is active. Hub sessions answer personal/org
 * operating questions and mutate Hub data (board, todos, support, sessions)
 * without code ship or Finalize. Distinct from Consult: Consult is
 * project-scoped; Hub is the org/user home surface.
 */
export function isHubModeActive(
  session: { session_mode?: string | null } | null | undefined,
): boolean {
  return normalizeSessionMode(session?.session_mode) === 'hub';
}

/**
 * Whether QA mode is active. QA sessions belong to the project's QA agent: they
 * draft cases or test an environment for Finalize and the readiness check, and
 * never ship code (no worktree, no Finalize, native Edit/Write blocked).
 */
export function isQaModeActive(
  session: { session_mode?: string | null } | null | undefined,
): boolean {
  return normalizeSessionMode(session?.session_mode) === 'qa';
}

/** Agent role that owns `qa` sessions. Mirrors QA_AGENT_ROLE in qa-agent-prompt.ts. */
const QA_ROLE = 'qa';

export function isQaAgent(agent: { role?: string | null } | null | undefined): boolean {
  return (agent?.role ?? '').trim().toLowerCase() === QA_ROLE;
}

/** The answer when a person starts a session with the QA agent, or writes in one. */
export const QA_AGENT_CHAT_REFUSAL = {
  error:
    'The QA agent works on its own, when Finalize or the QA readiness check needs it. It cannot be chatted with.',
  code: 'qa_agent_no_chat',
};

/**
 * Whether a turn of the QA agent may run in this session. The caller cannot tell:
 * REST routes a person uses start turns the same way the server does. The session
 * can, because only the server opens hidden sessions in QA mode.
 */
export function isServerQaSession(
  session: { session_mode?: string | null; hidden?: number | null } | null | undefined,
): boolean {
  return isQaModeActive(session) && session?.hidden === 1;
}

/**
 * QA mode and the QA agent are bound to each other: `qa` mode runs only on a
 * QA agent, and a QA agent runs only in `qa` mode. Otherwise a QA session could
 * be flipped into a shipping mode, or a dev session handed the QA preamble.
 */
export function validateQaSessionMode(
  agent: { role?: string | null } | null | undefined,
  mode: string,
): { error: string; message: string } | null {
  const qaAgent = isQaAgent(agent);
  if (mode === 'qa' && !qaAgent) {
    return {
      error: 'qa_mode_requires_qa_agent',
      message: "QA mode is only available on the project's QA agent.",
    };
  }
  if (qaAgent && mode !== 'qa') {
    return {
      error: 'qa_agent_requires_qa_mode',
      message: 'QA agent sessions always run in QA mode and cannot ship code.',
    };
  }
  return null;
}

/** Consult behavior: explicit consult mode, or legacy ask_mode rows (Ask retired). */
export function isConsultBehaviorActive(
  session: { session_mode?: string | null; ask_mode?: number | null } | null | undefined,
): boolean {
  return isConsultModeActive(session) || Number(session?.ask_mode ?? 0) !== 0;
}

/**
 * No code ship / Finalize: Consult, Hub, or legacy ask_mode. Used by spawn
 * and the session chrome so Hub and Consult share the non-shipping surface
 * without treating Hub as a project Consult session.
 */
export function isNonShippingSessionBehavior(
  session: { session_mode?: string | null; ask_mode?: number | null } | null | undefined,
): boolean {
  return (
    isHubModeActive(session) ||
    isQaModeActive(session) ||
    isOrchestrateModeActive(session) ||
    isConsultBehaviorActive(session)
  );
}

/** Default session_mode for newly created user-facing sessions. */
export function defaultSessionModeForProject(
  project: { mode?: string | null } | null | undefined,
): SessionMode {
  return project?.mode === 'workflow' ? 'consult' : 'chat';
}

/**
 * Agent roles that may NOT run Skill Builder mode. Skill Builder prepends a
 * dev-oriented coach prompt and force-loads skill-authoring skills, so it only
 * makes sense on a regular dev agent — running it on a docs / reviewer / legacy
 * skill-builder helper applies the wrong prompt + role assumptions.
 */
export const SKILL_BUILDER_INELIGIBLE_ROLES: readonly string[] = [
  'skill-builder',
  'reviewer',
  'docs',
  'hub-assistant',
  'qa',
  'product',
  'outreach',
];

/**
 * Whether an agent (by role) is eligible to run Skill Builder mode. The single
 * source of truth shared by the entry points (App.handleStartSkillBuilderMode,
 * extract-skill), the server mode-update guards, and the web/mobile mode pickers
 * so eligibility never drifts between where the option is offered and where the
 * mode is persisted.
 */
export function isSkillBuilderEligibleAgent(
  agent: { role?: string | null } | null | undefined,
): boolean {
  if (!agent) return false;
  return !SKILL_BUILDER_INELIGIBLE_ROLES.includes(agent.role ?? '');
}

/**
 * Whether a session has an isolated worktree usable for design mode — the single
 * source of truth shared by the mode route (which refuses to persist `design`
 * for a worktree-less session) and the chat spawn path (which disables design
 * behavior in the same case). Design mode writes artifacts under `design/` in
 * the session worktree and must NEVER fall back to the shared project checkout,
 * so "usable worktree" means a non-empty `worktree_path`. Keeping both callers
 * on this predicate prevents the accept-side and run-side checks from drifting.
 */
export function sessionHasUsableWorktree(
  session: { worktree_path?: string | null } | null | undefined,
): boolean {
  return !!(session?.worktree_path ?? '').trim();
}

/**
 * How the engine CLI may touch the workspace for one spawn.
 *
 * `readOnly` maps to Claude `--permission-mode plan` (and the equivalent
 * no-auto-approve flags on other engines), which also blocks Bash, so the Hub
 * wrappers (`board.sh`, `ah-api.sh`) cannot run. Only a legacy `ask_mode` row
 * with no Hub-writing mode gets it. Scoping is excluded because creating the
 * epic, phases and tickets is the whole job of the mode.
 *
 * `blockCodeMutationTools` disables Claude's native Edit/Write tools while
 * keeping Bash for Hub wrappers: Hub-only sessions (consult, hub, qa) always,
 * and scoping sessions unless they are a spike running in their own worktree.
 * A scoping session that merely has a worktree (e.g. switched over from Build)
 * is still planning-only; the prompt alone did not stop it from coding.
 *
 * `blockGitWrites` turns on the spawn `git` shim's write block, which covers
 * every engine (not just Claude's native tools) and Bash-driven commits.
 * Orchestrate gets it: the parent chat plans and starts worker sessions, and
 * any code change belongs in one of those workers. Non-spike scoping gets it
 * for the same reason.
 */
export function resolveCliWorkspaceAccess(args: {
  session: { session_mode?: string | null; ask_mode?: number | null };
  workflowProject: boolean;
  hasWorktree: boolean;
  /** Spike scoping session (see `isSpikeSession`): may edit code in its worktree. */
  spikeSession?: boolean;
}): { readOnly: boolean; blockCodeMutationTools: boolean; blockGitWrites: boolean } {
  const { session, workflowProject, hasWorktree, spikeSession = false } = args;
  const hubOnly =
    workflowProject ||
    isConsultModeActive(session) ||
    isOrchestrateModeActive(session) ||
    isHubModeActive(session) ||
    isQaModeActive(session);
  const scoping = isScopingModeActive(session);
  const scopingPlanOnly = scoping && !(spikeSession && hasWorktree);
  const legacyAsk = Number(session.ask_mode ?? 0) !== 0;
  return {
    readOnly: legacyAsk && !hubOnly && !scoping,
    blockCodeMutationTools: hubOnly || scopingPlanOnly,
    blockGitWrites: isOrchestrateModeActive(session) || scopingPlanOnly,
  };
}

/**
 * Whether a session row's effective mode differs between two snapshots. A run
 * started under one mode must not keep going under another, so the mode routes
 * stop the in-flight turn when this is true.
 */
export function sessionModeChanged(
  before: { session_mode?: string | null; ask_mode?: number | null },
  after: { session_mode?: string | null; ask_mode?: number | null },
): boolean {
  return (
    normalizeSessionMode(before.session_mode) !== normalizeSessionMode(after.session_mode) ||
    Number(before.ask_mode ?? 0) !== Number(after.ask_mode ?? 0)
  );
}

/** Label for a stored mode value. Unknown values read as `chat`. */
export function sessionModeLabel(mode: string | null | undefined): string {
  const labels: Record<SessionMode, string> = SESSION_MODE_LABELS;
  return labels[normalizeSessionMode(mode)];
}

/** The session settings a turn is stamped with. */
export interface TurnModeSettings {
  session_mode?: string | null;
  /** Undefined when this machine runs a Hub's session and the Hub did not send its level. */
  finalize_automation: string | undefined;
}

/** The settings to stamp for a session whose row lives on this server. */
export function turnModeSettings(row: {
  session_mode?: string | null;
  finalize_automation?: string | null;
}): TurnModeSettings {
  return {
    session_mode: row.session_mode,
    finalize_automation: resolveSessionFinalizeAutomation(row),
  };
}

function automationLevelSentence(level: string | undefined): string {
  if (level === undefined) return '';
  const value = parseFinalizeAutomation(level);
  return ` Separately from the mode, this session's Finalize automation level is ${finalizeAutomationLabel(value)} (\`${value}\`).`;
}

/**
 * Stamped into every turn's prompt, auto-continuations included. The
 * transcript may hold instructions from an earlier mode (a resumed CLI keeps
 * its history), so the agent is told which mode this turn runs in and that
 * it overrides older mode instructions.
 */
export function buildSessionModeTurnNotice(session: TurnModeSettings): string {
  const mode = normalizeSessionMode(session.session_mode);
  return [
    '## Current session mode',
    `This turn runs in **${sessionModeLabel(mode)}** mode (\`${mode}\`). Check this section at the start of every turn: the user can switch modes between turns, and the current mode's rules override instructions from earlier turns that ran in a different mode. Switching modes stops the run in progress, so a new turn always starts here.${automationLevelSentence(session.finalize_automation)}`,
  ].join('\n');
}

/**
 * One line added to the user message of every turn. The system prompt is not
 * re-sent on a resumed CLI thread, so this is what tells the model the mode
 * and the automation level on every turn, on every engine.
 */
export function buildSessionModeTurnTag(session: TurnModeSettings): string {
  const mode = normalizeSessionMode(session.session_mode);
  return `[Agent Hub: this turn runs in ${sessionModeLabel(mode)} mode (\`${mode}\`). Its rules override instructions from earlier turns in another mode.${automationLevelSentence(session.finalize_automation)}]`;
}

import { v4 as uuidv4 } from 'uuid';
import { SETUP_WIZARD_SESSION_PREFIXES } from '../shared/utils/setupSessions.js';
import { resolveAgentSpawnEngineAndModel } from './effective-model.js';
import { setSessionOwner } from './session-ownership.js';
import type { Agent, Project, RouteDeps, SessionRow } from './types.js';

/**
 * Guided "setup wizard" sessions are system-spawned, single-task sessions whose
 * entire instruction is the kickoff prompt the wizard route delivers as the
 * first user message: the Preview / Finalize / RUM / Deploy setup walkthroughs.
 * Each is created on a worktree-backed session named `[<Wizard> Setup] <project>`.
 *
 * They run in the agent's normal workspace, so the generic memory carryover that
 * `buildEnrichedPrompt` injects on the first turn (MEMORY.md + today's/yesterday's
 * daily notes) lands in them too. That carryover can contain a
 * "Session Summary (just completed)" block from a completely unrelated dev
 * effort. On a focused wizard turn that competes with — and has been observed to
 * override — the actual wizard task: a Preview Setup session (a76feed4) ignored
 * its kickoff entirely and instead resumed an unrelated "Deputy timesheet
 * mapping" dev task pulled from the carried summary.
 *
 * For these scoped task sessions the kickoff prompt is authoritative; workspace
 * memory adds noise and a concrete context-bleed risk, so the prompt builder
 * suppresses it (see `omitWorkspaceMemory` in `buildEnrichedPrompt`).
 */
export { SETUP_WIZARD_SESSION_PREFIXES };

/**
 * True when the session is one of the guided setup-wizard sessions whose
 * kickoff prompt is the sole authoritative instruction. Used to suppress the
 * first-turn workspace-memory carryover that would otherwise bleed unrelated
 * dev context into the wizard.
 */
export function isSetupWizardSession(
  session: { name?: string | null } | null | undefined,
): boolean {
  const name = session?.name;
  if (typeof name !== 'string') return false;
  return SETUP_WIZARD_SESSION_PREFIXES.some((prefix) => name.startsWith(prefix));
}

export interface StartSetupSessionArgs {
  project: Pick<Project, 'id' | 'name'>;
  agent: Agent;
  prefix: (typeof SETUP_WIZARD_SESSION_PREFIXES)[number];
  ownerUserId: string | null;
  /** Whether the session's agent may change what the project's dev server runs. */
  maySetDevServer: boolean;
  /** The first message. */
  prompt: (sessionId: string) => string;
  /**
   * Set when nobody will answer the session. `created` runs before the first
   * turn, `failed` when that turn could not be started.
   */
  unattended?: { created: (sessionId: string) => void; failed: (sessionId: string) => void };
}

/** Open a setup session in its own worktree and send its first message. */
export function startSetupSession(
  deps: Pick<RouteDeps, 'stmts' | 'config' | 'handleChat'>,
  args: StartSetupSessionArgs,
): { sessionId: string; session: SessionRow } {
  const { project, agent, prefix, ownerUserId, unattended } = args;
  const { stmts } = deps;
  const sessionId = uuidv4();
  const { engine, model } = resolveAgentSpawnEngineAndModel(deps.config, agent, ownerUserId);
  const name = `${prefix} ${project.name || project.id}`;
  // The first chat turn provisions the worktree, on a new branch.
  stmts.createSession.run(sessionId, agent.id, name, engine, model, 1, 0, 1);
  setSessionOwner(sessionId, ownerUserId);
  if (args.maySetDevServer) stmts.setSessionDevServerWizardProject?.run(project.id, sessionId);
  unattended?.created(sessionId);
  void deps
    .handleChat(null, {
      type: 'chat',
      agentId: agent.id,
      sessionId,
      content: args.prompt(sessionId),
    })
    .catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      console.warn(`[setup] ${prefix}: handleChat failed for session ${sessionId}: ${message}`);
      unattended?.failed(sessionId);
    });
  return { sessionId, session: stmts.getSession.get(sessionId) as SessionRow };
}

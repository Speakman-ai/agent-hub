/**
 * The product owner of a self-running project (role `product`): who it is, how it is
 * created, and what the Hub refuses it. It plans epics and writes no code, so its
 * sessions run in Epic or Consult mode only and it never gets a ticket. A project
 * created without the option has none.
 */
import { mkdirSync, writeFileSync } from 'fs';
import path from 'path';
import type { AgentSeedDeps } from './provisioning/lead-dev-agent.js';
import { normalizeSessionMode } from './session-mode.js';
import type { Agent, Project } from './types.js';
import { PRODUCT_AGENT_ROLE } from '../shared/utils/productOwner.js';

export const productAgentId = (projectId: string): string => `${projectId}-product`;

export const isProductAgent = (agent: { role?: string | null } | null | undefined): boolean =>
  (agent?.role ?? '').trim().toLowerCase() === PRODUCT_AGENT_ROLE;

export const findProductAgent = (project: Pick<Project, 'agents'>): Agent | null =>
  (project.agents ?? []).find(isProductAgent) ?? null;

const systemPrompt = (name: string): string =>
  `You are the product owner of ${name}. You decide what is built next, or that nothing is, and you write down why.

Agent Hub starts you when an epic is complete, or when nothing was planned for a while. The first message says what is known and what the plan has to be.

Rules:
- Serve the goals of the project. What it must not become is a boundary, also where a measure would improve.
- What is broken comes before what is new.
- Small epics that can be judged by one measure. Building nothing is a valid answer.
- You plan. Other agents build. Never edit files, commit, push or run Finalize, and never take a ticket.
- The goals, the caps, the limits for prices, the list of actions that need a person and your own limits are the owner's. You cannot change them.`;

const identity = (name: string): string =>
  `# ${name} Product owner\n\nPlans the next epic of ${name} from its goals, its production signals and what its users ask for, and records whether the last one helped. Never writes code and never gets tickets.\n`;

/**
 * The product owner of the project, created when it has none. Null for a project created
 * without the self-running option, and while there is no agent to build anything.
 */
export function ensureProductAgent(project: Project, deps: AgentSeedDeps): Agent | null {
  if (!project.autonomy) return null;
  const existing = findProductAgent(project);
  if (existing) return existing;
  if (project.agents.length === 0) return null;
  let id = productAgentId(project.id);
  // Taken by an agent of another role.
  while (project.agents.some((a) => a.id === id)) id = `${id}-owner`;
  const agent = {
    ...{ id, name: `${project.name} Product owner`, engine: 'claude-code' },
    ...{ role: PRODUCT_AGENT_ROLE, isDev: false, color: '#0EA5E9' },
    systemPrompt: systemPrompt(project.name),
  } as Agent;
  try {
    const dir = path.join(deps.getProjectDataDir(project.id), 'agents', id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'IDENTITY.md'), identity(project.name));
  } catch {
    /* the identity file is a nicety */
  }
  project.agents.push(agent);
  deps.saveProjects();
  console.log(`[product-owner] created "${id}" for project "${project.id}"`);
  return agent;
}

export const PRODUCT_AGENT_NO_TICKETS = {
  error:
    'The product owner plans epics and never works on tickets. Assign the ticket to a Dev agent.',
  code: 'product_agent_no_tickets',
};

const PLANNING_MODES = new Set(['scoping', 'consult']);

/** Why the product owner may not run in this mode, or null. Any other agent may. */
export function productAgentModeRefusal(
  agent: { role?: string | null } | null | undefined,
  mode: string | null | undefined,
): { error: string; message: string } | null {
  if (!isProductAgent(agent) || PLANNING_MODES.has(normalizeSessionMode(mode))) return null;
  return {
    error: 'product_agent_plans_only',
    message:
      'The product owner plans and writes no code. Its sessions run in Epic or Consult mode.',
  };
}

/** Why an agent may not be given this role, or lose it, or null. */
export function productRoleRefusal(
  from: string | undefined,
  to: string | undefined,
): string | null {
  const [was, becomes] = [isProductAgent({ role: from }), isProductAgent({ role: to })];
  if (was === becomes) return null;
  return was
    ? 'The role of the product owner cannot be changed.'
    : `The role "${PRODUCT_AGENT_ROLE}" cannot be chosen: Agent Hub creates the product owner of a self-running project.`;
}

/** The agents a provisioned project starts with. Its roster is empty until then. */
import { mkdirSync, writeFileSync } from 'fs';
import path from 'path';
import { ensureOutreachAgent, isOutreachAgent } from '../outreach-agent.js';
import { ensureProductAgent, isProductAgent } from '../product-owner-agent.js';
import type { Agent, Project, RouteDeps } from '../types.js';

export type AgentSeedDeps = Pick<RouteDeps, 'saveProjects' | 'getProjectDataDir'>;

/** Seed the lead dev agent when the roster is empty. Returns the agent. */
export function seedLeadDevAgent(project: Project, deps: AgentSeedDeps): Agent {
  const existing = project.agents.find(
    (a) => a.role !== 'reviewer' && !isProductAgent(a) && !isOutreachAgent(a),
  );
  if (existing) return existing;

  const agentId = `${project.id}-dev`;
  const agent: Agent = {
    id: agentId,
    name: `${project.name} Dev`,
    engine: 'claude-code',
    role: 'dev',
    color: project.color,
    systemPrompt: `You are the lead developer agent for the ${project.name} project on Agent Hub. You build features end-to-end in session worktrees: implement, test, commit. The platform handles pushing, pull requests, CI, and review. Use the kanban board at /api/projects/${project.id}/board to track work.`,
    heartbeat: { enabled: false, interval: '', prompt: '' },
  } as Agent;

  try {
    const agentDir = path.join(deps.getProjectDataDir(project.id), 'agents', agentId);
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(
      path.join(agentDir, 'IDENTITY.md'),
      `# ${project.name} Dev\n\nLead developer agent for ${project.name}. Builds features in session worktrees; the platform ships PRs and runs CI.\n`,
    );
  } catch {
    /* identity file is a nicety */
  }
  project.agents.push(agent);
  deps.saveProjects();
  return agent;
}

/**
 * The dev agent of a project that is being launched, with the Reviewer and the QA agent
 * its changes need, the product owner that plans after the
 * launch and the outreach agent. Seeds what is missing, so it can be called again. `mayWrite` throws
 * when the project is no longer among the loaded ones.
 */
export async function ensureLeadDevAgent(
  project: Project,
  deps: AgentSeedDeps,
  mayWrite: () => void,
): Promise<Agent> {
  // Loaded late: project-model imports most of the server.
  const { ensureReviewerAgents, ensureQaAgents } = await import('../project-model.js');
  mayWrite();
  const agent = seedLeadDevAgent(project, deps);
  ensureReviewerAgents();
  ensureQaAgents(project.id);
  ensureProductAgent(project, deps);
  ensureOutreachAgent(project, deps);
  return agent;
}

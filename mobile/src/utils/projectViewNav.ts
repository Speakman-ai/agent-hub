/**
 * Cross-project rules for the Chat | Code | Board tabs. The tabs can show a
 * project other than the active agent's (the drawer opens project B's board
 * while project A's agent stays active), so every action resolves against the
 * displayed project.
 */

export interface ProjectNavApp {
  agents?: any[];
  activeAgentId?: string | null;
  activeAgent?: { id?: string; projectId?: string } | null;
  setActiveAgentId: (id: string) => void;
  setActiveSessionId: (id: string) => void;
  handleOpenHandoffSession: (agentId: string, sessionId: string) => void;
}

export function projectAgents(agents: any[] | undefined, projectId: string | null | undefined) {
  return (agents || []).filter((a: any) => a.projectId === projectId && a.active !== false);
}

/**
 * Before opening Chat for a project: keep the active agent when it belongs to
 * it, otherwise make the project's first agent active. False when the project
 * has no active agent, so the caller opens a project page instead of Chat
 * (which would show another project's conversation).
 */
export function activateProjectChat(app: ProjectNavApp, projectId: string): boolean {
  if (app.activeAgent?.projectId === projectId) return true;
  const agent = projectAgents(app.agents, projectId)[0];
  if (!agent) return false;
  app.setActiveAgentId(agent.id);
  return true;
}

/** Select a session, switching to its agent when it is not the active one. */
export function openProjectSession(app: ProjectNavApp, session: any): void {
  if (!session?.id) return;
  if (session.agent_id && session.agent_id !== app.activeAgentId) {
    app.handleOpenHandoffSession(session.agent_id, session.id);
  } else {
    app.setActiveSessionId(session.id);
  }
}

/** Every agent's sessions in the project, newest first, one row per id. */
export function mergeProjectSessions(lists: Record<string, any[]>): any[] {
  const byId = new Map<string, any>();
  for (const [agentId, rows] of Object.entries(lists)) {
    for (const row of rows || []) {
      if (row?.id && !byId.has(row.id))
        byId.set(row.id, { ...row, agent_id: row.agent_id || agentId });
    }
  }
  return [...byId.values()].sort((a, b) =>
    String(b.updated_at || '').localeCompare(String(a.updated_at || '')),
  );
}

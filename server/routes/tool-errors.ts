import { Router } from 'express';
import type { SessionRow } from '../types.js';
import { getStmts } from '../db.js';
import { findAgent, findProject } from '../project-model.js';
import { parseToolError, writeToolError } from '../tool-errors.js';
import { registerPath, z } from '../openapi/registry.js';

const bodySchema = z.object({
  id: z.uuid().describe('Event id, reused when retrying the same submission.'),
  line: z.string().min(1).max(32768).describe('Canonical v1 or v2 TOOL_ERROR line.'),
});
const json = (schema: z.ZodType) => ({ 'application/json': { schema } });
const error = json(z.object({ error: z.string() }));
registerPath({
  method: 'post',
  path: '/api/projects/{projectId}/tool-errors',
  tags: ['Memory'],
  summary: 'Persist a tool error already written to a daily note',
  description:
    'Idempotent by event id. Does not append a note or echo a console line. Session attribution comes from the v2 tail or X-Agent-Hub-Session-Id header.',
  request: {
    params: z.object({ projectId: z.string() }),
    headers: z.object({ 'x-agent-hub-session-id': z.string().optional() }),
    body: { required: true, content: json(bodySchema) },
  },
  responses: {
    200: {
      description: 'Recorded (or already recorded).',
      content: json(z.object({ id: z.string() })),
    },
    400: { description: 'Invalid record or attribution.', content: error },
    404: { description: 'Project not found.', content: error },
    503: { description: 'Persistence unavailable; daily note remains intact.', content: error },
  },
});

export default function createToolErrorRoutes(): Router {
  const router = Router();
  router.post('/api/projects/:projectId/tool-errors', (req, res) => {
    const projectId = req.params.projectId;
    const project = findProject(projectId);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    const body = bodySchema.safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: 'Invalid tool error request' });
    const row = parseToolError(body.data.line, { id: body.data.id, projectId });
    if (!row) return res.status(400).json({ error: 'Invalid TOOL_ERROR line' });
    const sessionId = row.session_id ?? req.get('X-Agent-Hub-Session-Id') ?? null;
    let agentId = row.agent_id;
    if (sessionId) {
      const session = getStmts().getSession.get(sessionId) as SessionRow | undefined;
      if (!session || findAgent(session.agent_id)?.project.id !== projectId) {
        return res.status(400).json({ error: 'Session does not belong to this project' });
      }
      agentId ??= session.agent_id;
    }
    if (agentId && !project.agents?.some((agent) => agent.id === agentId)) {
      return res.status(400).json({ error: 'Agent does not belong to this project' });
    }
    const id = writeToolError(body.data.line, {
      ...{ id: body.data.id, projectId, sessionId, agentId },
      reportedBy: 'agent',
    });
    if (!id) return res.status(503).json({ error: 'Tool error persistence unavailable' });
    return res.json({ id });
  });
  return router;
}

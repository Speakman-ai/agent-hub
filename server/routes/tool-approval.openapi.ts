/**
 * Zod schemas + OpenAPI registration for the "Ask before commands" hook
 * endpoint (`server/routes/tool-approval.ts`).
 */
import { z, registerPath, registerComponent } from '../openapi/registry.js';

export const ToolApprovalRequestSchema = z
  .object({
    tool_name: z.string().min(1),
    tool_input: z.record(z.string(), z.unknown()).optional(),
    session_id: z.string().optional(),
    cwd: z.string().optional(),
    hook_event_name: z.string().optional(),
    tool_use_id: z.string().optional(),
  })
  .passthrough()
  .openapi({
    description:
      'The PreToolUse payload Claude Code writes to the hook on stdin, forwarded verbatim.',
  });

const ToolApprovalDecision = registerComponent(
  'ToolApprovalDecision',
  z
    .object({
      hookSpecificOutput: z.object({
        hookEventName: z.literal('PreToolUse'),
        permissionDecision: z.enum(['allow', 'deny']),
        permissionDecisionReason: z.string(),
      }),
    })
    .openapi({ description: 'Claude Code PreToolUse hook output, printed by the hook as is.' }),
);

const ErrorResponse = z.object({ error: z.string() });

registerPath({
  method: 'post',
  path: '/api/sessions/{sessionId}/tool-approval',
  tags: ['Sessions'],
  summary: 'Ask before commands: decide one Claude tool call',
  description:
    'Called by the PreToolUse hook Agent Hub installs (through `--settings`, outside the project folder) when a local work-in-place project has Ask before commands on. Reads that stay inside the project folder after resolving symlinks (relative paths resolve against the payload `cwd`) and side-effect-free tools are allowed at once. A shell command too long to show in full on the card is denied, as is a call covered by a saved Always allow rule. Anything else raises a chat approval card and holds the request open until the person answers, 30 minutes pass (deny), the turn stops (deny), or the caller disconnects (the card is cancelled). When the project no longer asks, the call is allowed. The hook blocks the tool call on any response other than an explicit decision.',
  request: {
    params: z.object({ sessionId: z.string() }),
    body: { content: { 'application/json': { schema: ToolApprovalRequestSchema } } },
  },
  responses: {
    200: {
      description: 'The decision.',
      content: { 'application/json': { schema: ToolApprovalDecision } },
    },
    400: {
      description: 'Missing `tool_name`. The hook blocks the call.',
      content: { 'application/json': { schema: ErrorResponse } },
    },
    403: {
      description: 'A session spawn key for a different session.',
      content: { 'application/json': { schema: ErrorResponse } },
    },
    404: {
      description: 'Unknown session or agent. The hook blocks the call.',
      content: { 'application/json': { schema: ErrorResponse } },
    },
  },
});

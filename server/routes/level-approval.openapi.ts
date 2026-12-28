/**
 * The 403 an agent key gets when it takes a session to Push or Auto Merge, or
 * starts Finalize at either level, without the owner's approval
 * (`session-level-approval.ts`). Shared by every route that applies the gate.
 */
import { z, registerComponent } from '../openapi/registry.js';

export const LevelApprovalRequiredError = registerComponent(
  'LevelApprovalRequiredError',
  z
    .object({
      error: z.literal('approval_required'),
      message: z.string().openapi({
        description: 'Why it was refused and the approval request to make, for the agent to relay.',
      }),
      action: z
        .enum(['set_level_push', 'set_level_merge', 'finalize_push', 'finalize_merge'])
        .openapi({
          description: 'The approval `action` that would allow this request.',
        }),
      target: z.string().openapi({ description: 'The approval `target`: the session id.' }),
    })
    .openapi({
      description:
        "An agent credential (any agent key: a session's spawn key, the Server Agent's, a spawn-recovery or autopilot key; the global API key project agents are spawned with; or any key presented to the desktop app's local server) asked for something that ships without a person pressing a button. It needs an approval request with this `action` and `target`, raised from the calling agent's own session and allowed by the session owner (Allow once, Always allow, or Allow for this session), unexpired and, except for Always allow, not yet used. After Allow for this session, each further call needs its own approval request, which is approved without asking. A person's login and the desktop window are never refused this way. Agents cannot answer approvals, so the answer is the owner's own.",
    }),
);

export function levelApprovalRequiredResponse(what: string) {
  return {
    description: `An agent key ${what} without the session owner's matching approval (\`approval_required\`). See LevelApprovalRequiredError.`,
    content: { 'application/json': { schema: LevelApprovalRequiredError } },
  };
}

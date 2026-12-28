/**
 * Ask the Hub whether it would start a Session forward card.
 *
 * A Hub session this computer runs keeps its row, epic and board on the Hub,
 * and its cards start there. This computer's copies cannot answer for it, so
 * the Hub runs the check its own press runs
 * (`POST /api/sessions/:sessionId/forward-check`).
 */
import { gatewayLinkFor, hubGatewayFetch } from './hub-gateway.js';
import type { Project } from './types.js';
import type { ExtractedForward } from '../shared/utils/extractForwardBlocks.js';

const HUB_FORWARD_CHECK_TIMEOUT_MS = 5_000;
/** When a second copy goes out, in case the first took a dead connection. */
const HUB_FORWARD_CHECK_STALL_MS = 1_500;

/**
 * The refusal reason, null when the Hub would start the card, or undefined
 * when it did not answer: unreachable, or too old to know the question.
 */
export async function askHubForwardRefusal(
  project: Project,
  sessionId: string,
  forward: ExtractedForward,
): Promise<string | null | undefined> {
  const link = gatewayLinkFor(project);
  if (!link) return undefined;
  try {
    const { res, done } = await hubGatewayFetch(
      { project, link },
      `/api/sessions/${encodeURIComponent(sessionId)}/forward-check`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          projectId: forward.projectId,
          agentId: forward.agentId,
          ...(forward.cardId ? { cardId: forward.cardId } : {}),
        }),
      },
      { timeoutMs: HUB_FORWARD_CHECK_TIMEOUT_MS, stallMs: HUB_FORWARD_CHECK_STALL_MS },
    );
    try {
      if (!res.ok) return undefined;
      const { refusal } = (await res.json()) as { refusal?: { error?: unknown } | null };
      if (refusal === null) return null;
      return typeof refusal?.error === 'string' ? refusal.error : undefined;
    } finally {
      done();
    }
  } catch {
    return undefined;
  }
}

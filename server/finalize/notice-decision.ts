/**
 * Record on a Finalize notice what was decided, so its buttons go away in every
 * client. Best-effort: the decision itself is stored elsewhere.
 */
import type { BroadcastFn, MessageRow, Stmts } from '../types.js';

export function markNoticeDecided(
  { stmts, broadcast }: { stmts: Stmts; broadcast: BroadcastFn },
  {
    sessionId,
    runId,
    kind,
    choice,
  }: { sessionId: string; runId: string; kind: string; choice: string },
): void {
  try {
    for (const row of stmts.getMessages.all(sessionId) as MessageRow[]) {
      if (row.role !== 'system' || !row.metadata?.includes(runId)) continue;
      const meta = JSON.parse(row.metadata) as {
        kind?: string;
        runId?: string;
        decision?: Record<string, unknown>;
      };
      if (meta.kind !== kind || meta.runId !== runId || !meta.decision) continue;
      stmts.updateMessageContentAndMetadata.run(
        row.content,
        JSON.stringify({ ...meta, decision: { ...meta.decision, choice } }),
        row.id,
      );
      const message = stmts.getMessageById.get(row.id) as MessageRow | undefined;
      if (message) broadcast({ type: 'message', sessionId, message });
    }
  } catch (err) {
    console.warn(
      `[finalize] could not mark run ${runId} as decided: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

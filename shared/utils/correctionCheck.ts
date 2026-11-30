/** Window event a "Turn into a check" action fires once its session exists. */
export const CORRECTION_CHECK_STARTED_EVENT = 'agenthub:correction-check-started';

export type CorrectionCheckSourceType = 'message' | 'finding';

export interface CorrectionCheckStartedDetail {
  sessionId: string;
  agentId: string;
  projectId: string;
}

export const TURN_INTO_CHECK_LABEL = 'Turn into a check';

/** True when a chat message can be offered the action: a sent user message with text. */
export function canTurnMessageIntoCheck(message: {
  id?: unknown;
  role?: unknown;
  content?: unknown;
  queued?: unknown;
  interrupted?: unknown;
}): boolean {
  if (message.role !== 'user' || message.queued || message.interrupted) return false;
  if (typeof message.id !== 'string' || !message.id || message.id.startsWith('temp-')) return false;
  return typeof message.content === 'string' && message.content.trim().length > 0;
}

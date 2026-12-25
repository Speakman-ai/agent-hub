/**
 * Broadcast type for a person's agreement to turn Finalize QA on: it is on now,
 * or it could not be. The notification fan-out maps it onto `qa_attention`.
 */
export const QA_TURN_ON_EVENT = 'qa_turn_on_result';

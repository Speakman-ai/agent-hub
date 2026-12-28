/**
 * Event type for a project whose Finalize QA stopped working: test accounts are
 * refused, or several runs in a row verified nothing. The notification fan-out
 * maps it onto `qa_attention`.
 */
export const QA_HEALTH_EVENT = 'qa_health';

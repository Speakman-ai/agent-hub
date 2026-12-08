/**
 * Window event App dispatches for every `session-updated` WebSocket message,
 * so components that hold their own copy of a session (the Start epic card)
 * follow changes made by the Planning toggle or another client.
 */
export const SESSION_UPDATED_WINDOW_EVENT = 'agenthub:session-updated';

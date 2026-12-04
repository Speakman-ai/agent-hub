/** Window event App.tsx re-dispatches for each `session_poller_updated` WS message. */
export const SESSION_POLLER_WS_EVENT = 'agenthub:session-poller-updated';

/** Window event App.tsx dispatches when a desktop machine connects or drops, so poller views re-read their machine state. */
export const SESSION_POLLERS_RELOAD_EVENT = 'agenthub:session-pollers-reload';

export {
  checkPollerForm,
  formatPollerClock,
  type PollerFormCheck,
  type PollerFormValues,
} from '@shared/utils/sessionPoller';

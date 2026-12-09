/**
 * Web instance of the shared notification preferences store
 * (`@shared/utils/notificationPrefsStore`), keyed by the signed-in email.
 */
import { createNotificationPrefsStore } from '@shared/utils/notificationPrefsStore';
import { api } from './api';
import { getUserEmail } from './auth';
import { getGatewayHubScope } from './gatewayProject';

export {
  applyPatch,
  type ChannelValues,
  type NotificationPrefsState,
  type PrefsMap,
} from '@shared/utils/notificationPrefsStore';

const store = createNotificationPrefsStore({
  getPrefs: () => api.getNotificationPreferences(),
  putPrefs: (patch) => api.updateNotificationPreferences(patch),
  // Another Hub keeps its own prefs, so it counts as another owner and earlier
  // answers are dropped. The desktop's local mode may have no signed-in email.
  currentOwner: () => `${getUserEmail() ?? ''}\0${getGatewayHubScope()}`,
});

export const {
  subscribe,
  getSnapshot,
  saveNotificationPrefs,
  isNotificationChannelEnabled,
  resetNotificationPrefsStoreForTests,
} = store;

export function loadNotificationPrefs(): void {
  void store.loadNotificationPrefs();
}

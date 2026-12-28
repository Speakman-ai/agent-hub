import { useEffect, useRef } from 'react';
import { api } from '../utils/api';
import { getAuthRecord } from '../utils/auth';
import {
  createChatNotifier,
  type ChatNotification,
  type ChatNotifierApi,
} from '../utils/googleChatNotifications';

/** Poll cadence. Keeps running in a hidden tab, where notices matter most. */
export const CHAT_NOTIFY_POLL_MS = 30_000;

/**
 * Announce new Google Chat messages for the signed-in user. `enabled` must be
 * false unless the user's Google connection can read Chat. A new notifier is
 * built whenever the signed-in user changes, so one account's baselines and
 * seen messages never carry over to the next.
 */
export function useGoogleChatNotifications({
  enabled,
  userId,
  onNotify,
  isViewingSpace,
  isMutedSpace,
  chatApi = api,
}: {
  enabled: boolean;
  userId: string | null;
  onNotify: (notice: ChatNotification) => void;
  isViewingSpace?: (spaceId: string) => boolean;
  isMutedSpace?: (spaceId: string) => boolean;
  chatApi?: ChatNotifierApi;
}): void {
  const onNotifyRef = useRef(onNotify);
  onNotifyRef.current = onNotify;
  const viewingRef = useRef(isViewingSpace);
  viewingRef.current = isViewingSpace;
  const mutedRef = useRef(isMutedSpace);
  mutedRef.current = isMutedSpace;
  const notifierRef = useRef<ReturnType<typeof createChatNotifier> | null>(null);

  useEffect(() => {
    if (!enabled) {
      notifierRef.current = null;
      return undefined;
    }
    const notifier = createChatNotifier({
      api: chatApi,
      isViewingSpace: (id) => !!viewingRef.current?.(id),
      isMutedSpace: (id) => !!mutedRef.current?.(id),
      onNotify: (n) => onNotifyRef.current(n),
    });
    notifierRef.current = notifier;
    void notifier.poll();
    return () => {
      // Requests started for this account may still resolve; dispose so they
      // can never notify after a sign-out or account switch.
      notifier.dispose();
      if (notifierRef.current === notifier) notifierRef.current = null;
    };
  }, [enabled, userId, chatApi]);

  useEffect(() => {
    if (!enabled) return undefined;
    const timer = setInterval(() => void notifierRef.current?.poll(), CHAT_NOTIFY_POLL_MS);
    return () => clearInterval(timer);
  }, [enabled, userId, chatApi]);
}

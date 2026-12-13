import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../utils/api';
import {
  isChannelActivityEvent,
  markChannelReadLocally,
  orderHubChannels,
  pickActiveChannel,
  readActiveChannelId,
  upsertHubChannel,
  writeActiveChannelId,
  type HubChannel,
} from '../utils/hubChannels';

const REFRESH_DEBOUNCE_MS = 400;

type ScopedList = { scope: string; channels: HubChannel[]; loaded: boolean };

/**
 * The Channels list for the signed-in user on the Hub named by `scope`.
 * Loads while `enabled`, keeps unread counts live by refetching on chat WS
 * events for any channel's session (there is no channel-list WS event), and
 * marks the open channel read as its messages arrive.
 *
 * The list belongs to the Hub that answered: after a Hub switch the hook
 * shows nothing until the new Hub answers, and a late answer or edit from
 * the previous Hub is dropped, so its session ids never reach the new Hub.
 */
export function useHubChannels(
  enabled: boolean,
  scope: string,
  /** The session whose transcript loaded successfully and is on screen, if any. */
  shownSessionId: string | null = null,
) {
  const [state, setState] = useState<ScopedList>({ scope, channels: [], loaded: false });
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const current = state.scope === scope;
  const channels = useMemo(() => (current ? state.channels : []), [current, state.channels]);
  const loaded = current && state.loaded;
  const [selectedId, setSelectedId] = useState<string | null>(readActiveChannelId);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;

  /** Apply `update` to the list only while `forScope` is still the shown Hub. */
  const setChannels = useCallback(
    (forScope: string, update: (prev: HubChannel[]) => HubChannel[]) => {
      if (scopeRef.current !== forScope) return;
      setState((prev) =>
        prev.scope === forScope ? { ...prev, channels: update(prev.channels) } : prev,
      );
    },
    [],
  );

  const active = useMemo(() => pickActiveChannel(channels, selectedId), [channels, selectedId]);

  const markRead = useCallback(
    (channelId: string) => {
      setChannels(scopeRef.current, (prev) => markChannelReadLocally(prev, channelId));
      api.markHubChannelRead(channelId).catch(() => {
        // The badge clears locally; the next refresh brings the server's count back.
      });
    },
    [setChannels],
  );

  // List answers are ordered: one older than an answer already applied, or
  // one requested before a local change (create, rename, archive, Clear)
  // landed, is dropped so it cannot undo that change. A dropped answer
  // schedules a fresh request, so the list still converges.
  const requestSeqRef = useRef(0);
  const appliedSeqRef = useRef(0);
  const changeSeqRef = useRef(0);
  const scheduleRefreshRef = useRef<() => void>(() => {});
  /** Mark that the list changed locally; answers requested before now are stale. */
  const invalidate = useCallback(() => {
    changeSeqRef.current += 1;
  }, []);

  const refresh = useCallback(async () => {
    const forScope = scopeRef.current;
    const seq = ++requestSeqRef.current;
    const changesAtStart = changeSeqRef.current;
    try {
      const body = await api.listHubChannels();
      if (scopeRef.current !== forScope) return;
      if (seq < appliedSeqRef.current) return;
      if (changesAtStart !== changeSeqRef.current) {
        scheduleRefreshRef.current();
        return;
      }
      appliedSeqRef.current = seq;
      const list = orderHubChannels(Array.isArray(body?.channels) ? body.channels : []);
      setState({ scope: forScope, channels: list, loaded: true });
    } catch {
      if (scopeRef.current !== forScope) return;
      setState((prev) =>
        prev.scope === forScope
          ? { ...prev, loaded: true }
          : { scope: forScope, channels: [], loaded: true },
      );
    }
  }, []);

  const scheduleRefresh = useCallback(() => {
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      void refresh();
    }, REFRESH_DEBOUNCE_MS);
  }, [refresh]);
  scheduleRefreshRef.current = scheduleRefresh;

  useEffect(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (enabled) void refresh();
  }, [enabled, scope, refresh]);

  useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    },
    [],
  );

  // Reads are acknowledged only for messages the user can see: the open
  // channel's transcript loaded and on screen, in a visible tab. This is the
  // only place a read is acknowledged (selecting a channel does not), so a
  // transcript that fails to load, is still loading, or arrives while the tab
  // is hidden leaves the channel unread here and on other devices.
  const visible = useDocumentVisible();
  const activeUnread = active?.unreadCount ?? 0;
  const activeId = active?.id ?? null;
  const activeShown = !!active && active.sessionId === shownSessionId;
  useEffect(() => {
    if (enabled && visible && activeShown && activeId && activeUnread > 0) markRead(activeId);
  }, [enabled, visible, activeShown, activeId, activeUnread, markRead]);
  // Counts may have moved while hidden; refetch when the tab comes back.
  const wasVisibleRef = useRef(visible);
  useEffect(() => {
    const cameBack = visible && !wasVisibleRef.current;
    wasVisibleRef.current = visible;
    if (cameBack && enabledRef.current) void refresh();
  }, [visible, refresh]);

  const sessionIds = useMemo(() => new Set(channels.map((c) => c.sessionId)), [channels]);
  const sessionIdsRef = useRef(sessionIds);
  sessionIdsRef.current = sessionIds;

  /** Feed every chat WS event here; refetches when one touches a channel. */
  const onWsEvent = useCallback(
    (data: any) => {
      if (!enabledRef.current) return;
      if (isChannelActivityEvent(data, sessionIdsRef.current)) scheduleRefresh();
    },
    [scheduleRefresh],
  );

  const select = useCallback((channelId: string) => {
    setSelectedId(channelId);
    writeActiveChannelId(channelId);
  }, []);

  const create = useCallback(
    async (input: { name: string; focus: string | null }) => {
      const forScope = scopeRef.current;
      invalidate();
      const { channel } = await api.createHubChannel(input);
      if (scopeRef.current !== forScope) return channel;
      invalidate();
      setChannels(forScope, (prev) => upsertHubChannel(prev, channel));
      select(channel.id);
      return channel;
    },
    [invalidate, select, setChannels],
  );

  const update = useCallback(
    async (id: string, input: { name?: string; focus?: string | null }) => {
      const forScope = scopeRef.current;
      invalidate();
      const { channel } = await api.updateHubChannel(id, input);
      invalidate();
      setChannels(forScope, (prev) => upsertHubChannel(prev, channel));
      return channel;
    },
    [invalidate, setChannels],
  );

  const archive = useCallback(
    async (id: string) => {
      const forScope = scopeRef.current;
      invalidate();
      await api.archiveHubChannel(id);
      invalidate();
      setChannels(forScope, (prev) => prev.filter((c) => c.id !== id));
    },
    [invalidate, setChannels],
  );

  /** Clearing Everything binds a fresh session to the same channel id. */
  const rebindSession = useCallback(
    (forScope: string, oldSessionId: string, newSessionId: string) => {
      invalidate();
      setChannels(forScope, (prev) =>
        prev.map((c) => (c.sessionId === oldSessionId ? { ...c, sessionId: newSessionId } : c)),
      );
    },
    [invalidate, setChannels],
  );

  return {
    /** The Hub this list belongs to; empty lists for any other Hub. */
    scope,
    channels,
    rebindSession,
    invalidate,
    loaded,
    active,
    select,
    create,
    update,
    archive,
    refresh,
    onWsEvent,
  };
}

export type HubChannelsState = ReturnType<typeof useHubChannels>;

function readDocumentVisible(): boolean {
  return typeof document === 'undefined' || document.visibilityState !== 'hidden';
}

/** Whether the page is showing (false while the browser tab is in the background). */
function useDocumentVisible(): boolean {
  const [visible, setVisible] = useState(readDocumentVisible);
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onChange = () => setVisible(readDocumentVisible());
    document.addEventListener('visibilitychange', onChange);
    return () => document.removeEventListener('visibilitychange', onChange);
  }, []);
  return visible;
}

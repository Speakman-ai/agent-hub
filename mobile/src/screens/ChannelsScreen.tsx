import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  View,
  Text,
  TextInput,
  Pressable,
  ScrollView,
  Modal,
  StyleSheet,
  Alert,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useFocusEffect, useIsFocused, useNavigation, useRoute } from '@react-navigation/native';
import { HUB_ASSISTANT_AGENT_ID } from '@shared/utils/hub';
import { useApp } from '../context/AppContext';
import { useAppActive } from '../hooks/useAppActive';
import { api } from '../utils/api';
import { colors } from '../theme/colors';
import BrandLogo from '../components/BrandLogo';
import ChannelsServerPicker from '../components/ChannelsServerPicker';
import ChatScreen from './ChatScreen';
import { useServerAgentAccountKey, useServerAgentSettings } from '../utils/serverAgentInstance';
import { takePreSimpleTarget, writeShellMode } from '../utils/simpleShell';
import {
  EMPTY_OWNED,
  channelSubtitle,
  channelsAssistantName,
  SERVER_AGENT_CHAT_MODE,
  channelsForAccount,
  channelsIntentFor,
  initialChannelsIntent,
  isAccountSwitch,
  pushChannelsIntent,
  selectChannelIntent,
  eventTouchesChannels,
  markChannelRead,
  parseHubChannels,
  resolveActiveChannel,
  shouldRebindChannel,
  unreadElsewhere,
  type ChannelsIntent,
  type HubChannel,
  type OwnedChannels,
} from '../utils/channelsShell';

type NamePrompt = { mode: 'create' } | { mode: 'rename'; channel: HubChannel };

/**
 * Channels: the user's hub assistant as a chat stream. It opens on
 * Everything; the hamburger lists the other channels. Sessions linked from
 * the stream open in Full Hub.
 */
export default function ChannelsScreen() {
  const navigation = useNavigation<any>();
  const route = useRoute<any>();
  const focused = useIsFocused();
  const {
    activeAgentId,
    activeSessionId,
    hubSessionId,
    clearHubChat,
    handleOpenHandoffSession,
    handleSwitchOrg,
    openSpawnedSession,
    setActiveSessionId,
    setHubFocused,
    setHubSessionId,
    setSessionEngine,
    setSessionModel,
    subscribeChannelActivity,
  } = useApp() as any;
  const assistantName = channelsAssistantName(useServerAgentSettings());
  // The list belongs to the account it was loaded for. This screen stays
  // mounted while the user switches server, account or org in Settings, so a
  // list from another account is never shown, bound or kept.
  const accountKey = useServerAgentAccountKey();
  const accountKeyRef = useRef(accountKey);
  accountKeyRef.current = accountKey;
  const [owned, setOwned] = useState<OwnedChannels>(EMPTY_OWNED);
  const channels = channelsForAccount(owned, accountKey);
  const loaded = !!accountKey && owned.key === accountKey && owned.loaded;
  // Every choice of channel and scroll target goes through the intent, which
  // carries its account: transitions (first activation, account switch, push,
  // drawer pick) are the pure rules in channelsShell, not per-effect resets.
  // Route params (a push) are applied by the push effect below, the only path.
  const [storedIntent, setIntent] = useState<ChannelsIntent>(() =>
    initialChannelsIntent(accountKey, null),
  );
  const intent = channelsIntentFor(storedIntent, accountKey);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [prompt, setPrompt] = useState<NamePrompt | null>(null);
  const active = resolveActiveChannel(channels, intent.channelId);

  // A push tap names the channel and the message to scroll to.
  useEffect(() => {
    const channelId = route.params?.channelId;
    const messageId = route.params?.messageId;
    if (typeof channelId !== 'string' && typeof messageId !== 'string') return;
    setIntent((prev) => pushChannelsIntent(prev, accountKeyRef.current, { channelId, messageId }));
    setDrawerOpen(false);
    navigation.setParams?.({ channelId: undefined, messageId: undefined });
  }, [route.params?.channelId, route.params?.messageId, navigation]);

  const loadSeq = useRef(0);
  const reload = useCallback(async () => {
    const key = accountKeyRef.current;
    if (!key) return;
    const seq = ++loadSeq.current;
    const current = () => seq === loadSeq.current && accountKeyRef.current === key;
    try {
      const next = parseHubChannels(await api.hubChannels.list());
      if (current()) setOwned({ key, list: next, loaded: true });
    } catch {
      // Keep this account's list; the next activity or focus retries.
      if (current()) {
        setOwned((prev) =>
          prev.key === key ? { ...prev, loaded: true } : { key, list: [], loaded: true },
        );
      }
    }
  }, []);

  // Store the intent as this account sees it (adopting a cold-start push),
  // close account-bound UI on a real switch, and load the account's list.
  const lastAccountRef = useRef(accountKey);
  useEffect(() => {
    setIntent((prev) => channelsIntentFor(prev, accountKey));
    if (accountKey === null || lastAccountRef.current === accountKey) return;
    const switched = isAccountSwitch(lastAccountRef.current, accountKey);
    lastAccountRef.current = accountKey;
    if (switched) {
      setDrawerOpen(false);
      setPrompt(null);
    }
    if (focused) void reload();
  }, [accountKey, focused, reload]);

  useFocusEffect(
    useCallback(() => {
      void writeShellMode('simple');
      void reload();
      setHubFocused(true);
      let live = true;
      const key = accountKeyRef.current;
      // Engine and model are the user's hub settings, the same for every channel.
      api
        .getHubSession()
        .then((body: any) => {
          if (!live || accountKeyRef.current !== key) return;
          if (body?.session?.engine) setSessionEngine(body.session.engine);
          if (body?.session?.model) setSessionModel(body.session.model);
        })
        .catch(() => undefined);
      return () => {
        live = false;
        setHubFocused(false);
      };
    }, [reload, setHubFocused, setSessionEngine, setSessionModel]),
  );

  // Bind the open channel's hub session on focus and on every switch. The
  // handoff path pins the sessions loader to it, so the loader cannot jump
  // to another channel's (newer) hub session.
  const activeAgentIdRef = useRef(activeAgentId);
  activeAgentIdRef.current = activeAgentId;
  const channelSessionId = active?.sessionId ?? null;
  useEffect(() => {
    if (!focused || !channelSessionId) return;
    setHubSessionId(channelSessionId);
    if (activeAgentIdRef.current !== HUB_ASSISTANT_AGENT_ID) {
      handleOpenHandoffSession(HUB_ASSISTANT_AGENT_ID, channelSessionId);
    } else {
      setActiveSessionId(channelSessionId);
    }
  }, [focused, channelSessionId, handleOpenHandoffSession, setActiveSessionId, setHubSessionId]);

  // A sessions load started before a channel switch (entering from a project
  // agent) still lands on the session it was asked for. Take the chosen
  // channel back. Clear moves the hub session too, so it is not undone here.
  useEffect(() => {
    if (!focused || !channelSessionId || !activeSessionId) return;
    if (
      shouldRebindChannel({
        channelSessionId,
        hubSessionId: hubSessionId ?? null,
        activeSessionId,
        activeAgentId: activeAgentId ?? null,
      })
    ) {
      setActiveSessionId(channelSessionId);
    }
  }, [focused, channelSessionId, hubSessionId, activeSessionId, activeAgentId, setActiveSessionId]);

  // Read means seen: the screen is focused and the app is in the foreground.
  // Messages that arrive while the phone is locked stay unread until then.
  const appActive = useAppActive();
  const visible = focused && appActive;
  const wasActiveRef = useRef(appActive);
  useEffect(() => {
    const returned = appActive && !wasActiveRef.current;
    wasActiveRef.current = appActive;
    // Back from the background: refresh, since the list may have missed activity.
    if (returned && focused) void reload();
  }, [appActive, focused, reload]);

  const activeId = active?.id ?? null;
  const activeUnread = active?.unreadCount ?? 0;
  useEffect(() => {
    if (!visible || !activeId || activeUnread === 0) return;
    setOwned((prev) =>
      prev.key === accountKeyRef.current
        ? { ...prev, list: markChannelRead(prev.list, activeId) }
        : prev,
    );
    api.hubChannels.markRead(activeId).catch(() => undefined);
  }, [visible, activeId, activeUnread]);

  // Unread counts follow channel activity live. Events come in bursts at the
  // end of a turn, so reloads are coalesced.
  const channelsRef = useRef(channels);
  channelsRef.current = channels;
  useEffect(() => {
    if (!subscribeChannelActivity) return undefined;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const unsubscribe = subscribeChannelActivity((event: any) => {
      if (!eventTouchesChannels(event, channelsRef.current)) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        void reload();
      }, 400);
    });
    return () => {
      if (timer) clearTimeout(timer);
      unsubscribe();
    };
  }, [subscribeChannelActivity, reload]);

  const openChannel = useCallback((channel: HubChannel) => {
    setIntent((prev) => selectChannelIntent(prev, accountKeyRef.current, channel.id));
    setDrawerOpen(false);
  }, []);

  const openSessionInFullHub = useCallback(
    (agentId: string, sessionId: string) => {
      if (!agentId || !sessionId) return;
      void writeShellMode('hub');
      handleOpenHandoffSession(agentId, sessionId);
      navigation.navigate('Chat');
    },
    [handleOpenHandoffSession, navigation],
  );

  // A row of the sessions sheet: a background run or a project session.
  // Leave Channels first. While it is focused it keeps the chat on the
  // channel, and a background run shares the channel's agent, so opening it
  // in place would be undone at once. The row then loads and opens in Full Hub.
  const openSpawnedInFullHub = useCallback(
    (row: { id: string; agent_id: string }) => {
      if (!row?.id || !row?.agent_id) return;
      void writeShellMode('hub');
      navigation.navigate('Chat');
      void openSpawnedSession(row);
    },
    [navigation, openSpawnedSession],
  );

  const openFullHub = useCallback(async () => {
    setDrawerOpen(false);
    await writeShellMode('hub');
    const target = await takePreSimpleTarget();
    if (target) {
      handleOpenHandoffSession(target.agentId, target.sessionId);
      navigation.navigate('Chat');
      return;
    }
    navigation.navigate('Hub');
  }, [handleOpenHandoffSession, navigation]);

  const archive = useCallback(
    (channel: HubChannel) => {
      Alert.alert(`Archive ${channel.name}?`, 'It leaves your channel list.', [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Archive',
          style: 'destructive',
          onPress: () => {
            const key = accountKeyRef.current;
            api.hubChannels
              .archive(channel.id)
              .then(() => {
                setIntent((prev) =>
                  prev.account === key && prev.channelId === channel.id
                    ? selectChannelIntent(prev, key, null)
                    : prev,
                );
                return reload();
              })
              .catch((err: unknown) =>
                Alert.alert('Archive', err instanceof Error ? err.message : 'Could not archive.'),
              );
          },
        },
      ]);
    },
    [reload],
  );

  const channelMenu = useCallback(
    (channel: HubChannel) => {
      if (channel.isMain) return;
      Alert.alert(channel.name, undefined, [
        { text: 'Rename', onPress: () => setPrompt({ mode: 'rename', channel }) },
        { text: 'Archive', style: 'destructive', onPress: () => archive(channel) },
        { text: 'Cancel', style: 'cancel' },
      ]);
    },
    [archive],
  );

  const submitPrompt = useCallback(
    async (name: string, focus: string) => {
      if (!prompt) return;
      const body = { name: name.trim(), focus: focus.trim() || null };
      try {
        if (prompt.mode === 'create') {
          // Owned by the account it was created under, so a reply that lands
          // after a switch cannot pick a channel for the next account.
          const key = accountKeyRef.current;
          const res: any = await api.hubChannels.create(body);
          if (res?.channel?.id) {
            setIntent((prev) => selectChannelIntent(prev, key, res.channel.id));
          }
          setDrawerOpen(false);
        } else {
          await api.hubChannels.update(prompt.channel.id, body);
        }
        setPrompt(null);
        await reload();
      } catch (err) {
        Alert.alert('Channel', err instanceof Error ? err.message : 'Could not save the channel.');
      }
    },
    [prompt, reload],
  );

  const badge = unreadElsewhere(channels, activeId);

  return (
    <SafeAreaView style={styles.screen} edges={['top']}>
      <View style={styles.header}>
        <Pressable
          testID="channels-menu"
          accessibilityRole="button"
          accessibilityLabel={badge > 0 ? `Channels, ${badge} unread` : 'Channels'}
          onPress={() => setDrawerOpen(true)}
          style={styles.menuButton}
        >
          <Text style={styles.menuIcon}>{'☰'}</Text>
          {badge > 0 ? <View testID="channels-menu-unread" style={styles.menuDot} /> : null}
        </Pressable>
        <BrandLogo variant="mark" size="xs" />
        <View style={styles.titleWrap}>
          <Text testID="channels-title" style={styles.title} numberOfLines={1}>
            {assistantName}
          </Text>
          {active ? (
            <Text testID="channels-channel-name" style={styles.channelName} numberOfLines={1}>
              {active.name}
            </Text>
          ) : null}
        </View>
        <ChannelsServerPicker onSwitchOrg={handleSwitchOrg} />
        {active && !active.isMain ? (
          <Pressable
            testID="channels-channel-menu"
            accessibilityRole="button"
            accessibilityLabel="Channel options"
            onPress={() => channelMenu(active)}
            style={styles.moreButton}
          >
            <Text style={styles.moreText}>{'⋯'}</Text>
          </Pressable>
        ) : null}
      </View>
      {active ? (
        <ChatScreen
          {...SERVER_AGENT_CHAT_MODE}
          assistantName={assistantName}
          focusMessageId={intent.messageId}
          focusRequest={intent.request}
          emptyHint={`Ask ${assistantName} anything.`}
          onOpenSession={openSessionInFullHub}
          onOpenSpawnedSession={openSpawnedInFullHub}
          onClearChat={
            active.isMain
              ? () => {
                  void Promise.resolve(clearHubChat()).then(() => reload());
                }
              : undefined
          }
        />
      ) : (
        <View style={styles.loading}>
          <Text style={styles.loadingText}>
            {loaded ? 'Could not load your channels.' : 'Loading…'}
          </Text>
        </View>
      )}

      <Modal
        visible={drawerOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setDrawerOpen(false)}
      >
        <View style={styles.drawerBackdrop}>
          <SafeAreaView style={styles.drawer} edges={['top', 'bottom']}>
            <Text style={styles.drawerTitle}>Channels</Text>
            <ScrollView testID="channels-list" style={styles.drawerList}>
              {channels.map((channel) => {
                const selected = channel.id === activeId;
                const subtitle = channelSubtitle(channel);
                return (
                  <Pressable
                    key={channel.id}
                    testID={`channel-row-${channel.id}`}
                    accessibilityRole="button"
                    accessibilityLabel={channel.name}
                    accessibilityState={{ selected }}
                    onPress={() => openChannel(channel)}
                    onLongPress={channel.isMain ? undefined : () => channelMenu(channel)}
                    style={[styles.row, selected && styles.rowSelected]}
                  >
                    <View style={styles.rowText}>
                      <Text style={styles.rowName} numberOfLines={1}>
                        {channel.name}
                      </Text>
                      {subtitle ? (
                        <Text style={styles.rowSubtitle} numberOfLines={1}>
                          {subtitle}
                        </Text>
                      ) : null}
                    </View>
                    {channel.unreadCount > 0 && !selected ? (
                      <View testID={`channel-unread-${channel.id}`} style={styles.unread}>
                        <Text style={styles.unreadText}>
                          {channel.unreadCount > 99 ? '99+' : channel.unreadCount}
                        </Text>
                      </View>
                    ) : null}
                  </Pressable>
                );
              })}
              <Pressable
                testID="channels-new"
                accessibilityRole="button"
                accessibilityLabel="New channel"
                onPress={() => setPrompt({ mode: 'create' })}
                style={styles.row}
              >
                <Text style={styles.newText}>+ New channel</Text>
              </Pressable>
            </ScrollView>
            <Pressable
              testID="channels-full-hub"
              accessibilityRole="button"
              accessibilityLabel="Full Hub"
              onPress={() => void openFullHub()}
              style={styles.fullHub}
            >
              <Text style={styles.fullHubText}>Full Hub</Text>
            </Pressable>
          </SafeAreaView>
          <Pressable
            testID="channels-drawer-close"
            accessibilityLabel="Close channels"
            style={styles.drawerScrim}
            onPress={() => setDrawerOpen(false)}
          />
        </View>
        {prompt ? (
          <ChannelNamePrompt
            prompt={prompt}
            onCancel={() => setPrompt(null)}
            onSubmit={submitPrompt}
          />
        ) : null}
      </Modal>
      {prompt && !drawerOpen ? (
        <Modal transparent animationType="fade" onRequestClose={() => setPrompt(null)}>
          <ChannelNamePrompt
            prompt={prompt}
            onCancel={() => setPrompt(null)}
            onSubmit={submitPrompt}
          />
        </Modal>
      ) : null}
    </SafeAreaView>
  );
}

function ChannelNamePrompt({
  prompt,
  onCancel,
  onSubmit,
}: {
  prompt: NamePrompt;
  onCancel: () => void;
  onSubmit: (name: string, focus: string) => Promise<void>;
}) {
  const editing = prompt.mode === 'rename' ? prompt.channel : null;
  const [name, setName] = useState(editing?.name ?? '');
  const [focus, setFocus] = useState(editing?.focus ?? '');
  const [saving, setSaving] = useState(false);
  const canSave = name.trim().length > 0 && !saving;
  const title = useMemo(() => (editing ? 'Rename channel' : 'New channel'), [editing]);
  return (
    <View style={styles.promptBackdrop}>
      <View testID="channel-name-prompt" style={styles.prompt}>
        <Text style={styles.promptTitle}>{title}</Text>
        <TextInput
          testID="channel-name-input"
          value={name}
          onChangeText={setName}
          placeholder="Name"
          placeholderTextColor={colors.gray600}
          style={styles.input}
          autoFocus
        />
        <TextInput
          testID="channel-focus-input"
          value={focus}
          onChangeText={setFocus}
          placeholder="Focus (optional), e.g. Only the mobile app"
          placeholderTextColor={colors.gray600}
          style={styles.input}
        />
        <View style={styles.promptButtons}>
          <Pressable onPress={onCancel} style={styles.promptButton} accessibilityRole="button">
            <Text style={styles.promptCancel}>Cancel</Text>
          </Pressable>
          <Pressable
            testID="channel-name-save"
            accessibilityRole="button"
            disabled={!canSave}
            onPress={() => {
              setSaving(true);
              void onSubmit(name, focus).finally(() => setSaving(false));
            }}
            style={[styles.promptButton, styles.promptSave, !canSave && styles.disabled]}
          >
            <Text style={styles.promptSaveText}>{editing ? 'Save' : 'Create'}</Text>
          </Pressable>
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.gray950 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.gray800,
  },
  menuButton: { padding: 6 },
  menuIcon: { color: colors.gray300, fontSize: 22 },
  menuDot: {
    position: 'absolute',
    top: 4,
    right: 2,
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: colors.sky400,
  },
  titleWrap: { flex: 1, minWidth: 0 },
  title: { color: colors.white, fontSize: 16, fontWeight: '600' },
  channelName: { color: colors.gray500, fontSize: 12 },
  moreButton: { paddingHorizontal: 8, paddingVertical: 4 },
  moreText: { color: colors.gray300, fontSize: 20 },
  loading: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  loadingText: { color: colors.gray500 },
  drawerBackdrop: { flex: 1, flexDirection: 'row' },
  drawer: {
    width: '80%',
    maxWidth: 340,
    backgroundColor: colors.gray900,
    paddingHorizontal: 8,
  },
  drawerScrim: { flex: 1, backgroundColor: 'rgba(0,0,0,0.5)' },
  drawerTitle: {
    color: colors.white,
    fontSize: 20,
    fontWeight: '700',
    paddingHorizontal: 8,
    paddingVertical: 12,
  },
  drawerList: { flex: 1 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderRadius: 12,
    paddingHorizontal: 10,
    paddingVertical: 10,
  },
  rowSelected: { backgroundColor: colors.gray800 },
  rowText: { flex: 1, minWidth: 0 },
  rowName: { color: colors.gray100, fontSize: 15, fontWeight: '600' },
  rowSubtitle: { color: colors.gray500, fontSize: 12, marginTop: 2 },
  unread: {
    minWidth: 20,
    paddingHorizontal: 6,
    height: 20,
    borderRadius: 10,
    backgroundColor: colors.sky400,
    alignItems: 'center',
    justifyContent: 'center',
  },
  unreadText: { color: colors.white, fontSize: 11, fontWeight: '700' },
  newText: { color: colors.sky300, fontSize: 15, fontWeight: '600' },
  fullHub: {
    margin: 8,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: colors.gray700,
    paddingVertical: 8,
    alignItems: 'center',
  },
  fullHubText: { color: colors.gray200, fontSize: 13, fontWeight: '600' },
  promptBackdrop: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: 'rgba(0,0,0,0.6)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
  },
  prompt: {
    width: '100%',
    maxWidth: 360,
    borderRadius: 16,
    backgroundColor: colors.gray900,
    padding: 16,
    gap: 10,
  },
  promptTitle: { color: colors.white, fontSize: 16, fontWeight: '700' },
  input: {
    color: colors.gray100,
    fontSize: 14,
    borderRadius: 10,
    backgroundColor: colors.gray950,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  promptButtons: { flexDirection: 'row', justifyContent: 'flex-end', gap: 8 },
  promptButton: { paddingHorizontal: 14, paddingVertical: 8, borderRadius: 999 },
  promptCancel: { color: colors.gray300, fontWeight: '600' },
  promptSave: { backgroundColor: colors.blue600 },
  promptSaveText: { color: colors.white, fontWeight: '600' },
  disabled: { opacity: 0.5 },
});

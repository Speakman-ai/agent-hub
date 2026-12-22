import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  AppState,
  FlatList,
  Linking,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import type { CaptureCardDraft } from '@shared/utils/captureCard';
import {
  applyNewestSlackPage,
  applyOlderSlackPage,
  buildSlackCardDraft,
  buildSlackSessionSeed,
  buildSlackTodoDraft,
  slackAppCreateUrl,
  slackConversationLabel,
  slackOlderBoundary,
  slackTsToIso,
  type SlackConnectionWire,
  type SlackConversationWire,
  type SlackMessageView,
  type SlackMessageWire,
} from '@shared/utils/slackInbox';
import CaptureToTicketModal from '../components/CaptureToTicketModal';
import SlackDrafts from '../components/SlackDrafts';
import StartSessionModal from '../components/StartSessionModal';
import WindowKeyboardAvoidingView from '../components/WindowKeyboardAvoidingView';
import { useApp } from '../context/AppContext';
import { useHubChatSnapshot } from '../hooks/useHubChat';
import { colors } from '../theme/colors';
import { api } from '../utils/api';

const POLL_MS = 10_000;

type Open = { channelId: string; title: string; threadTs: string | null };

/** The user's own Slack. Remounted per saved login so nothing carries over. */
export default function SlackInboxScreen({ navigation }: any) {
  const { account } = useHubChatSnapshot();
  return <AccountSlackInbox key={account} navigation={navigation} />;
}

function AccountSlackInbox({ navigation }: any) {
  const [connections, setConnections] = useState<SlackConnectionWire[] | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    setError('');
    try {
      setConnections((await api.listSlackConnections()).connections);
    } catch (err: any) {
      setError(err?.message || 'Failed to load Slack');
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  if (!connections) {
    return (
      <View style={styles.root}>
        {error ? (
          <TouchableOpacity onPress={() => void load()}>
            <Text style={styles.error}>{error}. Tap to retry.</Text>
          </TouchableOpacity>
        ) : (
          <ActivityIndicator color={colors.sky400} style={styles.spinner} />
        )}
      </View>
    );
  }

  const selected = connections.find((c) => c.id === selectedId) ?? connections[0];
  const showForm = adding || !selected;

  const disconnect = (c: SlackConnectionWire) =>
    Alert.alert(`Disconnect ${c.teamName}?`, 'Replies waiting for approval there are deleted.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Disconnect',
        style: 'destructive',
        onPress: () =>
          void api
            .disconnectSlack(c.id)
            .then(load)
            .catch((err: any) => setError(err?.message || 'Failed to disconnect')),
      },
    ]);

  return (
    <View style={styles.root} testID="slack-inbox">
      {connections.length ? (
        <ScrollView horizontal style={styles.tabs} contentContainerStyle={styles.tabsRow}>
          {connections.map((c) => (
            <TouchableOpacity
              key={c.id}
              onPress={() => {
                setSelectedId(c.id);
                setAdding(false);
              }}
              onLongPress={() => disconnect(c)}
              accessibilityHint="Hold to disconnect"
              testID={`slack-workspace-${c.id}`}
            >
              <Text style={!showForm && c.id === selected?.id ? styles.tabActive : styles.tab}>
                {c.teamName}
              </Text>
            </TouchableOpacity>
          ))}
          <TouchableOpacity onPress={() => setAdding(true)} testID="slack-add-workspace">
            <Text style={styles.link}>Add workspace</Text>
          </TouchableOpacity>
          {!showForm && selected ? (
            <TouchableOpacity onPress={() => disconnect(selected)}>
              <Text style={styles.tab}>Disconnect</Text>
            </TouchableOpacity>
          ) : null}
        </ScrollView>
      ) : null}
      {error ? <Text style={styles.error}>{error}</Text> : null}
      {showForm ? (
        <ConnectForm
          onConnected={(c) => {
            setAdding(false);
            setSelectedId(c.id);
            void load();
          }}
        />
      ) : (
        <Workspace key={selected.id} connection={selected} navigation={navigation} />
      )}
    </View>
  );
}

function ConnectForm({ onConnected }: { onConnected: (c: SlackConnectionWire) => void }) {
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const connect = async () => {
    setBusy(true);
    setError('');
    try {
      onConnected((await api.connectSlack(token.trim())).connection);
    } catch (err: any) {
      setError(err?.message || 'Could not connect');
      setBusy(false);
    }
  };

  return (
    <ScrollView contentContainerStyle={styles.form} keyboardShouldPersistTaps="handled">
      <Text style={styles.heading}>Connect a Slack workspace</Text>
      <Text style={styles.body}>Repeat these steps for each workspace you want to add.</Text>
      <TouchableOpacity onPress={() => void Linking.openURL(slackAppCreateUrl())}>
        <Text style={styles.link}>1. Create the Slack app, pick the workspace, and confirm</Text>
      </TouchableOpacity>
      <Text style={styles.body}>
        2. Tap Install to Workspace and allow it. Some workspaces ask an admin first.
      </Text>
      <Text style={styles.body}>
        3. Open OAuth & Permissions, copy the User OAuth Token, and paste it here.
      </Text>
      <TextInput
        value={token}
        onChangeText={setToken}
        secureTextEntry
        autoCapitalize="none"
        autoCorrect={false}
        placeholder="xoxp-..."
        placeholderTextColor={colors.gray600}
        accessibilityLabel="User OAuth Token"
        style={styles.input}
        testID="slack-token"
      />
      {error ? <Text style={styles.error}>{error}</Text> : null}
      <TouchableOpacity
        disabled={busy || !token.trim()}
        onPress={() => void connect()}
        style={styles.button}
        testID="slack-connect"
      >
        <Text style={styles.buttonText}>{busy ? 'Connecting' : 'Connect'}</Text>
      </TouchableOpacity>
    </ScrollView>
  );
}

function Workspace({
  connection,
  navigation,
}: {
  connection: SlackConnectionWire;
  navigation: any;
}) {
  const { setActiveAgentId, setActiveSessionId } = useApp() as any;
  const [conversations, setConversations] = useState<SlackConversationWire[]>([]);
  const [mentions, setMentions] = useState<SlackMessageWire[]>([]);
  const [tab, setTab] = useState<'conversations' | 'mentions' | 'add'>('conversations');
  const [filter, setFilter] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [open, setOpen] = useState<Open | null>(null);
  const [ticket, setTicket] = useState<CaptureCardDraft | null>(null);
  const [seed, setSeed] = useState<ReturnType<typeof buildSlackSessionSeed> | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    const [list, found] = await Promise.allSettled([
      api.listSlackConversations(connection.id),
      api.listSlackMentions(connection.id),
    ]);
    if (!alive.current) return;
    if (list.status === 'fulfilled') setConversations(list.value.conversations);
    if (found.status === 'fulfilled') setMentions(found.value.messages);
    const failed = [list, found].find((r) => r.status === 'rejected') as
      | PromiseRejectedResult
      | undefined;
    if (failed) setError(failed.reason?.message || 'Failed to load Slack');
    setLoading(false);
  }, [connection.id]);
  useEffect(() => {
    void load();
  }, [load]);

  const setInInbox = async (c: SlackConversationWire, inInbox: boolean) => {
    try {
      await api.setSlackInboxChannel(connection.id, c.id, inInbox);
      setConversations((all) => all.map((row) => (row.id === c.id ? { ...row, inInbox } : row)));
    } catch (err: any) {
      setError(err?.message || 'Failed to update the channel');
    }
  };

  const showActions = (message: SlackMessageWire, earlier: SlackMessageWire[] = []) => {
    const context = {
      connection,
      conversation: message.channelName ?? open?.title ?? message.channelId,
      message,
    };
    // Android shows at most three alert buttons; tapping outside dismisses it.
    Alert.alert(
      message.userName,
      message.text.slice(0, 200),
      [
        {
          text: 'Send to agent',
          onPress: () => setSeed(buildSlackSessionSeed(context, earlier)),
        },
        { text: 'Create ticket', onPress: () => setTicket(buildSlackCardDraft(context)) },
        {
          text: 'Add to todos',
          onPress: () =>
            void api
              .createTodo(buildSlackTodoDraft(context))
              .then(() => Alert.alert('Added to todos'))
              .catch((err: any) =>
                Alert.alert('Could not add to todos', err?.message || 'Request failed'),
              ),
        },
      ],
      { cancelable: true },
    );
  };

  const modals = (
    <>
      {ticket ? <CaptureToTicketModal draft={ticket} onClose={() => setTicket(null)} /> : null}
      {seed ? (
        <StartSessionModal
          contextLabel={seed.label}
          seedMessage={seed.seed}
          defaultName={seed.name}
          autoStart
          onClose={() => setSeed(null)}
          onStarted={(session: any) => {
            if (session?.agent_id && session?.id) {
              setActiveAgentId(session.agent_id);
              setActiveSessionId(session.id);
              navigation?.navigate?.('Chat');
            }
          }}
        />
      ) : null}
    </>
  );

  if (open) {
    return (
      <>
        <Conversation
          key={`${open.channelId}:${open.threadTs ?? ''}`}
          connectionId={connection.id}
          open={open}
          onActions={showActions}
          onOpenThread={(threadTs) => setOpen({ ...open, threadTs })}
          onBack={() => setOpen(open.threadTs ? { ...open, threadTs: null } : null)}
        />
        {modals}
      </>
    );
  }

  const query = filter.trim().toLowerCase();
  const rows = conversations.filter(
    (c) =>
      (tab === 'add' ? c.kind === 'channel' && !c.inInbox : c.inInbox) &&
      (!query || c.name.toLowerCase().includes(query)),
  );

  return (
    <View style={styles.root}>
      <View style={styles.tabsRow}>
        {(
          [
            ['conversations', 'Conversations'],
            ['mentions', 'Mentions'],
            ['add', 'Add channels'],
          ] as const
        ).map(([id, label]) => (
          <TouchableOpacity key={id} onPress={() => setTab(id)} testID={`slack-tab-${id}`}>
            <Text style={tab === id ? styles.tabActive : styles.tab}>{label}</Text>
          </TouchableOpacity>
        ))}
      </View>
      {error ? <Text style={styles.error}>{error}</Text> : null}
      <SlackDrafts connectionId={connection.id} />
      {tab === 'mentions' ? (
        <FlatList
          data={mentions}
          keyExtractor={(m) => `${m.channelId}:${m.ts}`}
          contentContainerStyle={styles.listPad}
          refreshing={loading}
          onRefresh={() => void load()}
          renderItem={({ item }) => (
            <MessageRow
              message={item}
              onActions={() => showActions(item)}
              threadLabel="Open conversation"
              onOpenThread={() =>
                setOpen({
                  channelId: item.channelId,
                  title: item.channelName ?? item.channelId,
                  threadTs: item.threadTs,
                })
              }
            />
          )}
          ListEmptyComponent={
            loading ? undefined : (
              <Text style={styles.muted}>Nobody has mentioned you recently.</Text>
            )
          }
        />
      ) : (
        <>
          <TextInput
            value={filter}
            onChangeText={setFilter}
            placeholder="Find"
            placeholderTextColor={colors.gray600}
            accessibilityLabel="Find a conversation"
            style={[styles.input, styles.filter]}
          />
          <FlatList
            data={rows}
            keyExtractor={(c) => c.id}
            contentContainerStyle={styles.listPad}
            keyboardShouldPersistTaps="handled"
            refreshing={loading}
            onRefresh={() => void load()}
            renderItem={({ item }) => (
              <View style={styles.conversation}>
                <TouchableOpacity
                  style={styles.grow}
                  onPress={() =>
                    tab === 'add'
                      ? void setInInbox(item, true)
                      : setOpen({
                          channelId: item.id,
                          title: slackConversationLabel(item),
                          threadTs: null,
                        })
                  }
                  testID={`slack-conversation-${item.id}`}
                >
                  <Text style={styles.name}>{slackConversationLabel(item)}</Text>
                  {item.lastMessage && tab !== 'add' ? (
                    <Text style={styles.preview} numberOfLines={1}>
                      {item.lastMessage.text}
                    </Text>
                  ) : null}
                </TouchableOpacity>
                {item.kind === 'channel' ? (
                  <TouchableOpacity onPress={() => void setInInbox(item, tab === 'add')}>
                    <Text style={styles.link}>{tab === 'add' ? 'Add' : 'Remove'}</Text>
                  </TouchableOpacity>
                ) : null}
              </View>
            )}
            ListEmptyComponent={
              loading ? undefined : <Text style={styles.muted}>Nothing here. Pull to refresh.</Text>
            }
          />
        </>
      )}
      {modals}
    </View>
  );
}

function MessageRow({
  message,
  onActions,
  onOpenThread,
  threadLabel,
}: {
  message: SlackMessageWire;
  onActions: () => void;
  onOpenThread?: () => void;
  threadLabel?: string;
}) {
  const iso = slackTsToIso(message.ts);
  return (
    <View style={[styles.message, message.isSelf && styles.messageMine]}>
      <Text style={styles.sender}>
        {message.isSelf ? 'You' : message.userName}
        {message.channelName ? ` · ${message.channelName}` : ''}
        {iso ? ` · ${new Date(iso).toLocaleString()}` : ''}
      </Text>
      <Text style={styles.text}>{message.text}</Text>
      <View style={styles.rowActions}>
        {onOpenThread ? (
          <TouchableOpacity onPress={onOpenThread}>
            <Text style={styles.link}>{threadLabel}</Text>
          </TouchableOpacity>
        ) : null}
        <TouchableOpacity onPress={onActions} testID={`slack-actions-${message.ts}`}>
          <Text style={styles.link}>Actions</Text>
        </TouchableOpacity>
        <TouchableOpacity onPress={() => void Linking.openURL(message.permalink)}>
          <Text style={styles.link}>
            {message.fileCount ? `${message.fileCount} attached, open in Slack` : 'Open in Slack'}
          </Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

function Conversation({
  connectionId,
  open,
  onActions,
  onOpenThread,
  onBack,
}: {
  connectionId: string;
  open: Open;
  onActions: (message: SlackMessageWire, earlier: SlackMessageWire[]) => void;
  onOpenThread: (threadTs: string) => void;
  onBack: () => void;
}) {
  const { channelId, threadTs, title } = open;
  const [view, setView] = useState<SlackMessageView | null>(null);
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [sendError, setSendError] = useState('');
  const [loadingOlder, setLoadingOlder] = useState(false);
  const seq = useRef(0);
  const messages = view?.messages ?? [];
  const olderThan = slackOlderBoundary(view);

  const refresh = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const page = await api.listSlackMessages(connectionId, channelId, { threadTs });
      if (mine !== seq.current) return;
      setView((prev) => applyNewestSlackPage(prev, page));
      setError('');
    } catch (err: any) {
      if (mine === seq.current) setError(err?.message || 'Failed to load messages');
    }
  }, [connectionId, channelId, threadTs]);

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => {
      if (AppState.currentState === 'active') void refresh();
    }, POLL_MS);
    return () => {
      seq.current++;
      clearInterval(timer);
    };
  }, [refresh]);

  const loadOlder = async () => {
    if (!olderThan || loadingOlder) return;
    setLoadingOlder(true);
    try {
      const page = await api.listSlackMessages(connectionId, channelId, { before: olderThan });
      setView((prev) => applyOlderSlackPage(prev, page, olderThan));
    } catch (err: any) {
      setError(err?.message || 'Failed to load older messages');
    } finally {
      setLoadingOlder(false);
    }
  };

  const send = async () => {
    setSending(true);
    setSendError('');
    try {
      await api.sendSlackMessage(connectionId, channelId, {
        text: text.trim(),
        ...(threadTs ? { threadTs } : {}),
      });
      setText('');
    } catch (err: any) {
      setSendError(err?.message || 'Failed to send');
    } finally {
      setSending(false);
      void refresh();
    }
  };

  return (
    <WindowKeyboardAvoidingView style={styles.root} testID="slack-conversation">
      <View style={styles.header}>
        <TouchableOpacity onPress={onBack} accessibilityLabel="Back" testID="slack-back">
          <Text style={styles.link}>Back</Text>
        </TouchableOpacity>
        <Text style={styles.name} numberOfLines={1}>
          {threadTs ? `Thread in ${title}` : title}
        </Text>
      </View>
      {error ? <Text style={styles.error}>{error}</Text> : null}
      {!view && !error ? (
        <ActivityIndicator color={colors.sky400} style={styles.spinner} />
      ) : (
        <FlatList
          // Inverted keeps the newest message in view as others load.
          inverted
          style={styles.grow}
          data={[...messages].reverse()}
          keyExtractor={(m) => m.ts}
          contentContainerStyle={styles.listPad}
          onEndReached={() => void loadOlder()}
          ListFooterComponent={
            loadingOlder ? <ActivityIndicator color={colors.sky400} /> : undefined
          }
          renderItem={({ item }) => (
            <MessageRow
              message={item}
              onActions={() =>
                onActions(
                  item,
                  messages.filter((m) => m.ts < item.ts),
                )
              }
              threadLabel={item.replyCount ? `Thread (${item.replyCount})` : 'Reply in thread'}
              onOpenThread={threadTs ? undefined : () => onOpenThread(item.threadTs ?? item.ts)}
            />
          )}
        />
      )}
      {sendError ? <Text style={styles.error}>{sendError}</Text> : null}
      <View style={styles.composer}>
        <TextInput
          style={[styles.input, styles.grow]}
          value={text}
          onChangeText={setText}
          editable={!sending}
          multiline
          placeholder={threadTs ? 'Reply in thread' : 'Message'}
          placeholderTextColor={colors.gray600}
          testID="slack-input"
        />
        <TouchableOpacity
          onPress={() => void send()}
          disabled={!text.trim() || sending}
          style={styles.button}
          testID="slack-send"
        >
          <Text style={styles.buttonText}>Send</Text>
        </TouchableOpacity>
      </View>
    </WindowKeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.gray950 },
  grow: { flex: 1 },
  spinner: { marginTop: 24 },
  muted: { color: colors.gray400, fontSize: 13, textAlign: 'center', padding: 24 },
  error: { color: colors.red400, fontSize: 12, padding: 12 },
  tabs: { flexGrow: 0, borderBottomWidth: 1, borderBottomColor: colors.gray800 },
  tabsRow: { flexDirection: 'row', alignItems: 'center', gap: 16, padding: 12 },
  tab: { color: colors.gray400, fontSize: 13 },
  tabActive: { color: colors.gray100, fontSize: 13, fontWeight: '600' },
  link: { color: colors.sky300, fontSize: 13 },
  form: { padding: 16, gap: 14 },
  heading: { color: colors.gray100, fontSize: 17, fontWeight: '600' },
  body: { color: colors.gray200, fontSize: 14 },
  listPad: { padding: 12, gap: 8 },
  conversation: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    padding: 12,
    borderRadius: 8,
    backgroundColor: colors.gray900,
  },
  name: { color: colors.gray100, fontSize: 15, fontWeight: '600', flexShrink: 1 },
  preview: { color: colors.gray400, fontSize: 12, marginTop: 2 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    padding: 12,
    borderBottomWidth: 1,
    borderBottomColor: colors.gray800,
  },
  message: { padding: 10, borderRadius: 8, backgroundColor: colors.gray900 },
  messageMine: { backgroundColor: colors.gray800 },
  sender: { color: colors.gray400, fontSize: 11, marginBottom: 2 },
  text: { color: colors.gray100, fontSize: 14 },
  rowActions: { flexDirection: 'row', flexWrap: 'wrap', gap: 16, marginTop: 6 },
  composer: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: 8,
    padding: 10,
    borderTopWidth: 1,
    borderTopColor: colors.gray800,
  },
  input: {
    color: colors.gray100,
    borderWidth: 1,
    borderColor: colors.gray800,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    maxHeight: 120,
    backgroundColor: colors.gray900,
  },
  filter: { marginHorizontal: 12 },
  button: {
    backgroundColor: '#0284c7',
    borderRadius: 8,
    paddingHorizontal: 14,
    paddingVertical: 10,
    alignItems: 'center',
  },
  buttonText: { color: '#fff', fontSize: 13, fontWeight: '600' },
});

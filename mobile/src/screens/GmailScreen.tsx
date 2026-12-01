import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  FlatList,
  Linking,
  Modal,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { SidebarContext } from '../context/SidebarContext';
import { useApp } from '../context/AppContext';
import { api } from '../utils/api';
import { colors } from '../theme/colors';
import { GMAIL_SURFACE_SCOPES, hasGmailReadScope, hasGmailSendScope } from '../utils/googleSurface';
import { buildEmailTodoDraft, gmailThreadDeepLink } from '@shared/utils/captureTodo';
import { buildEmailSessionSeed } from '@shared/utils/sessionSeed';
import { buildEmailCardDraft, type CaptureCardDraft } from '@shared/utils/captureCard';
import CaptureToTicketModal from '../components/CaptureToTicketModal';
import StartSessionModal from '../components/StartSessionModal';
import GmailImportantSection from '../components/GmailImportantSection';
import type { GmailImportantThread } from '@shared/utils/gmailImportance';
import { CONNECTIONS_SETTINGS_PARAMS } from '../utils/settingsTabs';
import {
  ALL_INBOXES,
  buildGmailReplyBody,
  defaultGoogleAccount,
  fetchAcrossGoogleAccounts,
  googleAccountColor,
  googleAccountParam,
  inboxAccounts,
  linkedGoogleAccounts,
  resolveInboxSelection,
  type GoogleAccountFetchFailure,
  type LinkedGoogleAccount,
} from '@shared/utils/googleAccounts';

export { GMAIL_SURFACE_SCOPES };

const EMPTY_PINS: ReadonlySet<string> = new Set();
const pinKey = (accountId: string, threadId: string) => `${accountId}\u0000${threadId}`;

/**
 * Split a comma/semicolon/whitespace-separated recipient string into a trimmed,
 * de-duplicated email list. Exported for unit testing the compose flow.
 */
export function parseRecipients(value: any): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of String(value || '').split(/[,;\s]+/)) {
    const email = raw.trim();
    if (email && !seen.has(email.toLowerCase())) {
      seen.add(email.toLowerCase());
      out.push(email);
    }
  }
  return out;
}

/** Build the POST body for `/api/google/gmail/messages`. Exported for testing. */
export function buildSendBody(form: any) {
  const cc = parseRecipients(form.cc);
  return {
    to: parseRecipients(form.to),
    ...(cc.length ? { cc } : {}),
    subject: String(form.subject || '').trim() || undefined,
    text: String(form.body || ''),
  };
}

export function gmailReturnTo() {
  // Gmail is a global, per-user surface — the return hash carries no project.
  return '/#/gmail';
}

export async function openGmailOAuth({ apiClient, openURL, accountId }: any) {
  const body = await apiClient.startGoogleOAuth({
    returnTo: gmailReturnTo(),
    scopes: GMAIL_SURFACE_SCOPES,
    ...(accountId ? { accountId } : {}),
  });
  await openURL(body.authorizeUrl);
  return body.authorizeUrl;
}

/**
 * Threads for an inbox selection (one account, or All inboxes), each tagged
 * with the account it came from. Gmail's thread list carries no timestamp, so
 * All inboxes keeps each account's newest-first block in account order.
 * Exported so the fan-out is testable without a native runtime.
 */
export async function loadInboxThreads(
  apiClient: any,
  selection: string | null,
  accounts: LinkedGoogleAccount[],
): Promise<{ threads: any[]; failures: GoogleAccountFetchFailure[] }> {
  const reading = inboxAccounts(selection, accounts, hasGmailReadScope).filter((a) =>
    hasGmailReadScope(a),
  );
  const { items, failures } = await fetchAcrossGoogleAccounts<any>(reading, async (account) => {
    const body = await apiClient.listGoogleGmailThreads({
      maxResults: 25,
      account: googleAccountParam(account),
    });
    return body?.threads || [];
  });
  return { threads: items, failures };
}

/** Inbox picker: one chip per readable account, plus All inboxes with two or more. */
export function InboxSwitcher({
  accounts,
  inbox,
  onSelect,
  onEnable,
}: {
  accounts: LinkedGoogleAccount[];
  inbox: string | null;
  onSelect?: (selection: string) => void;
  onEnable?: (accountId: string) => void;
}) {
  const readable = accounts.filter((a) => hasGmailReadScope(a));
  const options = [
    ...(readable.length > 1 ? [{ value: ALL_INBOXES, label: 'All inboxes', color: null }] : []),
    ...readable.map((a) => ({
      value: a.accountId,
      label: a.email,
      color: googleAccountColor(accounts, a.accountId),
    })),
  ];
  return (
    <View style={styles.switcher}>
      {options.map((o) => (
        <TouchableOpacity
          key={o.value}
          onPress={() => onSelect?.(o.value)}
          style={[styles.switcherChip, inbox === o.value && styles.switcherChipActive]}
          accessibilityRole="tab"
          accessibilityState={{ selected: inbox === o.value }}
          accessibilityLabel={`Inbox ${o.label}`}
        >
          {o.color ? <View style={[styles.accountDot, { backgroundColor: o.color }]} /> : null}
          <Text style={styles.switcherText} numberOfLines={1}>
            {o.label}
          </Text>
        </TouchableOpacity>
      ))}
      {accounts
        .filter((a) => !hasGmailReadScope(a))
        .map((a) => (
          <TouchableOpacity
            key={a.accountId}
            onPress={() => onEnable?.(a.accountId)}
            style={styles.switcherChip}
            accessibilityLabel={`Enable Gmail for ${a.email}`}
          >
            <Text style={styles.switcherEnable}>Enable Gmail for {a.email}</Text>
          </TouchableOpacity>
        ))}
    </View>
  );
}

export function GmailContent({
  loading,
  threadsLoading,
  error,
  status,
  threads,
  onRefresh,
  onConnect,
  onOpenSettings,
  onCompose,
  onOpenThread,
  importantSection = null,
  pinnedKeys = EMPTY_PINS,
  inbox = null,
  onSelectInbox,
  onEnableAccount,
}: any) {
  const connected = !!status?.connected;
  const configured = status?.serverConfigured !== false;
  const accounts = linkedGoogleAccounts(status);
  const gmailEnabled = accounts.some((a) => hasGmailReadScope(a));
  const canSend = accounts.some((a) => hasGmailSendScope(a));
  const allInboxes = inbox === ALL_INBOXES;

  if (loading) {
    return (
      <View style={styles.centerCard}>
        <ActivityIndicator color={colors.blue400} />
        <Text style={styles.muted}>Loading Gmail...</Text>
      </View>
    );
  }

  let empty: any = null;
  if (!configured && !connected) {
    empty = {
      title: 'Google is not configured',
      body: 'An Admin needs to add the Google OAuth app before Gmail can connect.',
      action: 'Open Connections',
      onAction: onOpenSettings,
    };
  } else if (!connected) {
    empty = {
      title: 'Connect Google to use Gmail',
      body: 'Mail stays server-side through the Google proxy. Connect your account to continue.',
      action: 'Connect Google',
      onAction: onConnect,
    };
  } else if (!gmailEnabled) {
    empty = {
      title: 'Enable Gmail access',
      body: `Connected as ${status?.email || 'Google account'}, but Gmail access has not been granted yet.`,
      action: 'Enable Gmail',
      onAction: onConnect,
    };
  }
  const showImportant = connected && gmailEnabled && importantSection;
  // Pins are per account: hide a thread only when its own account pinned it.
  const listThreads = (threads || []).filter(
    (t: any) => !t?.id || !pinnedKeys.has(pinKey(t.accountId ?? '', t.id)),
  );
  if (!empty && !threads?.length && !threadsLoading) {
    empty = {
      title: 'No messages',
      body: 'Your recent threads will appear here. Compose a message or refresh after new mail arrives.',
      action: canSend ? 'Compose' : null,
      onAction: onCompose,
    };
  }

  return (
    <View style={styles.content}>
      <View style={styles.headerRow}>
        <View>
          <Text style={styles.kicker}>Gmail</Text>
          <Text style={styles.title}>Mail</Text>
        </View>
        <View style={styles.headerActions}>
          <TouchableOpacity onPress={onRefresh} style={styles.secondaryButton}>
            <Text style={styles.secondaryButtonText}>
              {threadsLoading ? 'Refreshing' : 'Refresh'}
            </Text>
          </TouchableOpacity>
          {connected && canSend ? (
            <TouchableOpacity onPress={onCompose} style={styles.primaryButton}>
              <Text style={styles.primaryButtonText}>Compose</Text>
            </TouchableOpacity>
          ) : null}
        </View>
      </View>

      {error ? <Text style={styles.errorText}>{error}</Text> : null}

      {connected && accounts.length > 1 ? (
        <InboxSwitcher
          accounts={accounts}
          inbox={inbox}
          onSelect={onSelectInbox}
          onEnable={onEnableAccount}
        />
      ) : null}

      {empty ? (
        <>
          {showImportant ? importantSection : null}
          <View style={styles.emptyCard}>
            <Text style={styles.emptyTitle}>{empty.title}</Text>
            <Text style={styles.emptyBody}>{empty.body}</Text>
            {empty.action ? (
              <TouchableOpacity onPress={empty.onAction} style={styles.primaryButton}>
                <Text style={styles.primaryButtonText}>{empty.action}</Text>
              </TouchableOpacity>
            ) : null}
          </View>
        </>
      ) : (
        <FlatList
          data={listThreads}
          ListHeaderComponent={showImportant ? importantSection : null}
          keyExtractor={(item: any, index) =>
            `${item.accountId ?? ''}:${item.id || `${item.snippet}-${index}`}`
          }
          renderItem={({ item }: any) => (
            <TouchableOpacity
              onPress={() => onOpenThread(item)}
              style={[
                styles.threadCard,
                allInboxes
                  ? {
                      borderLeftWidth: 3,
                      borderLeftColor: googleAccountColor(accounts, item.accountId),
                    }
                  : null,
              ]}
            >
              <Text style={styles.threadSnippet} numberOfLines={2}>
                {item.snippet || '(no preview)'}
              </Text>
              {allInboxes && item.accountEmail ? (
                <Text style={styles.messageMeta}>{item.accountEmail}</Text>
              ) : null}
            </TouchableOpacity>
          )}
        />
      )}
    </View>
  );
}

export function ComposeModal({
  accounts = [],
  initialAccountId = '',
  saving,
  error,
  onClose,
  onSend,
}: any) {
  const [form, setForm] = useState({ to: '', cc: '', subject: '', body: '' });
  const [accountId, setAccountId] = useState<string>(initialAccountId);
  const setField = (field: string, value: any) =>
    setForm((current: any) => ({ ...current, [field]: value }));
  const valid = parseRecipients(form.to).length > 0 && String(form.body || '').trim().length > 0;
  return (
    <Modal visible transparent animationType="fade" onRequestClose={onClose}>
      <View style={styles.modalBackdrop}>
        <View style={styles.modalCard}>
          <ScrollView>
            <Text style={styles.modalTitle}>New message</Text>
            {accounts.length > 1 ? (
              <>
                <Text style={styles.inputLabel}>From</Text>
                <View style={styles.switcher}>
                  {accounts.map((a: LinkedGoogleAccount) => (
                    <TouchableOpacity
                      key={a.accountId}
                      onPress={() => setAccountId(a.accountId)}
                      style={[
                        styles.switcherChip,
                        accountId === a.accountId && styles.switcherChipActive,
                      ]}
                      accessibilityRole="radio"
                      accessibilityState={{ selected: accountId === a.accountId }}
                      accessibilityLabel={`Send from ${a.email}`}
                    >
                      <Text style={styles.switcherText}>{a.email}</Text>
                    </TouchableOpacity>
                  ))}
                </View>
              </>
            ) : null}
            <Text style={styles.inputLabel}>To</Text>
            <TextInput
              value={form.to}
              onChangeText={(v: any) => setField('to', v)}
              autoCapitalize="none"
              keyboardType="email-address"
              placeholder="alice@example.com, bob@example.com"
              placeholderTextColor={colors.gray500}
              style={styles.input}
            />
            <Text style={styles.inputLabel}>Cc</Text>
            <TextInput
              value={form.cc}
              onChangeText={(v: any) => setField('cc', v)}
              autoCapitalize="none"
              keyboardType="email-address"
              placeholderTextColor={colors.gray500}
              style={styles.input}
            />
            <Text style={styles.inputLabel}>Subject</Text>
            <TextInput
              value={form.subject}
              onChangeText={(v: any) => setField('subject', v)}
              placeholderTextColor={colors.gray500}
              style={styles.input}
            />
            <Text style={styles.inputLabel}>Message</Text>
            <TextInput
              value={form.body}
              onChangeText={(v: any) => setField('body', v)}
              style={[styles.input, styles.textArea]}
              multiline
              placeholderTextColor={colors.gray500}
            />
            {error ? <Text style={styles.errorText}>{error}</Text> : null}
            <View style={styles.modalActions}>
              <TouchableOpacity onPress={onClose} style={styles.secondaryButton}>
                <Text style={styles.secondaryButtonText}>Cancel</Text>
              </TouchableOpacity>
              <TouchableOpacity
                disabled={!valid || saving}
                onPress={() => onSend(form, accountId)}
                style={[styles.primaryButton, (!valid || saving) && styles.disabledButton]}
              >
                <Text style={styles.primaryButtonText}>{saving ? 'Sending' : 'Send'}</Text>
              </TouchableOpacity>
            </View>
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}

function ThreadModal({
  visible,
  loading,
  error,
  subject,
  messages,
  capturing,
  captured,
  onCapture,
  onTicket,
  onStartSession,
  onClose,
  onDismiss,
  accountEmail,
  canReply,
  replying,
  replyError,
  onReply,
}: any) {
  const [reply, setReply] = useState('');
  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      onRequestClose={onClose}
      onDismiss={onDismiss}
    >
      <View style={styles.modalBackdrop}>
        <View style={styles.modalCard}>
          <View style={styles.threadHeader}>
            <Text style={[styles.modalTitle, { flex: 1, marginBottom: 0 }]} numberOfLines={1}>
              {subject || '(no subject)'}
            </Text>
            <TouchableOpacity
              onPress={onCapture}
              disabled={loading || capturing}
              style={styles.captureButton}
              accessibilityLabel="Add to todos"
            >
              <Text style={styles.captureButtonText}>
                {capturing ? 'Adding…' : captured ? '✓ Added' : '+ Todo'}
              </Text>
            </TouchableOpacity>
            <TouchableOpacity
              onPress={onTicket}
              disabled={loading}
              style={styles.captureButton}
              accessibilityLabel="Create ticket"
            >
              <Text style={styles.captureButtonText}>+ Ticket</Text>
            </TouchableOpacity>
            <TouchableOpacity
              onPress={onStartSession}
              disabled={loading}
              style={styles.captureButton}
              accessibilityLabel="Start session with this email as context"
            >
              <Text style={styles.captureButtonText}>Session</Text>
            </TouchableOpacity>
          </View>
          <ScrollView>
            {loading ? (
              <View style={styles.centerCard}>
                <ActivityIndicator color={colors.blue400} />
                <Text style={styles.muted}>Loading thread...</Text>
              </View>
            ) : error ? (
              <Text style={styles.errorText}>{error}</Text>
            ) : (
              (messages || []).map((message: any, index: number) => (
                <View key={message.id || index} style={styles.messageCard}>
                  <Text style={styles.messageFrom} numberOfLines={1}>
                    {message.from || '(unknown sender)'}
                  </Text>
                  {message.date ? <Text style={styles.messageMeta}>{message.date}</Text> : null}
                  <Text style={styles.messageBody}>
                    {message.bodyText || message.snippet || '(no content)'}
                  </Text>
                </View>
              ))
            )}
          </ScrollView>
          {canReply && onReply && !loading && !error && messages?.length ? (
            <View style={styles.replyBox}>
              <TextInput
                value={reply}
                onChangeText={setReply}
                multiline
                accessibilityLabel="Reply"
                placeholder={accountEmail ? `Reply as ${accountEmail}` : 'Reply'}
                placeholderTextColor={colors.gray500}
                style={[styles.input, styles.replyInput]}
              />
              {replyError ? <Text style={styles.errorText}>{replyError}</Text> : null}
            </View>
          ) : null}
          <View style={styles.modalActions}>
            <TouchableOpacity onPress={onClose} style={styles.secondaryButton}>
              <Text style={styles.secondaryButtonText}>Close</Text>
            </TouchableOpacity>
            {canReply && onReply && !loading && !error && messages?.length ? (
              <TouchableOpacity
                disabled={!reply.trim() || replying}
                onPress={async () => {
                  if (await onReply(reply)) setReply('');
                }}
                style={[styles.primaryButton, (!reply.trim() || replying) && styles.disabledButton]}
                accessibilityLabel="Send reply"
              >
                <Text style={styles.primaryButtonText}>{replying ? 'Sending' : 'Send reply'}</Text>
              </TouchableOpacity>
            ) : null}
          </View>
        </View>
      </View>
    </Modal>
  );
}

/**
 * Build the "Start session with this email" seed from an open thread + its
 * loaded messages. Pure and exported so the modal-sequencing flow is testable
 * without a native runtime. Prefers the first message carrying real headers.
 */
export function buildThreadSessionSeed(
  openThread: { id: string; subject?: string } | null,
  threadMessages: any[],
): { label: string; seed: string } | null {
  if (!openThread) return null;
  const first =
    (threadMessages || []).find((m: any) => m.subject || m.from || m.snippet) ||
    (threadMessages || [])[0];
  const subject = first?.subject ?? openThread.subject ?? '';
  return {
    label: `Email: ${subject || '(no subject)'}`,
    seed: buildEmailSessionSeed({
      subject,
      from: first?.from ?? null,
      to: first?.to ?? null,
      snippet: first?.snippet ?? null,
      bodyText: first?.bodyText ?? null,
      deepLink: gmailThreadDeepLink(openThread.id),
    }),
  };
}

export default function GmailScreen({ navigation }: any) {
  const sidebar = React.useContext(SidebarContext);
  const { setActiveAgentId, setActiveSessionId } = useApp();
  const [status, setStatus] = useState<any>(null);
  const [threads, setThreads] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [threadsLoading, setThreadsLoading] = useState(false);
  const [error, setError] = useState<any>(null);
  const [composeOpen, setComposeOpen] = useState(false);
  const [composeError, setComposeError] = useState<any>(null);
  const [sending, setSending] = useState(false);
  const [openThread, setOpenThread] = useState<any>(null);
  // The thread Modal stays MOUNTED (so its native dismissal completes) while
  // `threadVisible` toggles its presentation. A follow-up modal (ticket /
  // session picker) is handed off only once dismissal finishes — see
  // `requestThreadDismiss` / `finishThreadDismiss`.
  const [threadVisible, setThreadVisible] = useState(false);
  const [threadMessages, setThreadMessages] = useState<any[]>([]);
  const [threadLoading, setThreadLoading] = useState(false);
  const [threadError, setThreadError] = useState<any>(null);
  const [capturing, setCapturing] = useState(false);
  const [captured, setCaptured] = useState(false);
  // Async work for the thread modal (detail loads, replies, captures) must
  // only touch state while the conversation it started for is still open.
  // `conversationRef` changes when a different thread opens or the modal
  // closes; `detailRef` changes on every detail load, so only the newest load
  // of the open thread commits.
  const conversationRef = useRef(0);
  const detailRef = useRef(0);
  // The inbox in view right now, for async completions that reload it.
  const inboxRef = useRef<string | null>(null);
  // Changes whenever the compose window opens or closes, so a send that
  // finishes later can't close or show errors in a newer compose window.
  const composeRef = useRef(0);
  const setCompose = (open: boolean) => {
    composeRef.current += 1;
    setComposeError(null);
    setSending(false);
    setComposeOpen(open);
  };
  const [ticketDraft, setTicketDraft] = useState<CaptureCardDraft | null>(null);
  const [sessionSeed, setSessionSeed] = useState<{ label: string; seed: string } | null>(null);
  // Threads each account's importance scan pinned, by account id; hidden from
  // the regular list.
  const [pinned, setPinned] = useState<Record<string, GmailImportantThread[]>>({});
  const setPinnedFor = useCallback((accountId: string, threads: GmailImportantThread[]) => {
    setPinned((prev) => (prev[accountId] === threads ? prev : { ...prev, [accountId]: threads }));
  }, []);
  const [inbox, setInbox] = useState<string | null>(null);
  const [replying, setReplying] = useState(false);
  const [replyError, setReplyError] = useState<string | null>(null);
  // What to open AFTER the thread modal finishes dismissing. Held in a ref (not
  // state) because it is consumed by the dismissal-completion callback, not
  // rendered. `null` means "just close the thread".
  const pendingThreadHandoffRef = useRef<
    | { kind: 'session'; seed: { label: string; seed: string } }
    | { kind: 'ticket'; draft: CaptureCardDraft }
    | null
  >(null);

  // Each load takes a ticket; only the latest may commit state, so a slow
  // response for an inbox the user already left can't overwrite the new one.
  const loadSeq = useRef(0);
  const load = useCallback(async (requested: string | null) => {
    const seq = ++loadSeq.current;
    const current = () => seq === loadSeq.current;
    setError(null);
    setThreadsLoading(true);
    try {
      const nextStatus = await api.getGoogleStatus();
      if (!current()) return;
      setStatus(nextStatus);
      const accounts = linkedGoogleAccounts(nextStatus);
      const selection = resolveInboxSelection(requested, accounts, hasGmailReadScope);
      setInbox(selection);
      inboxRef.current = selection;
      if (nextStatus.connected) {
        const { threads: next, failures } = await loadInboxThreads(api, selection, accounts);
        if (!current()) return;
        setThreads(next);
        if (failures.length) {
          setError(failures.map((f) => `${f.account.email}: ${f.error}`).join('; '));
        }
      } else {
        setThreads([]);
      }
    } catch (err: any) {
      if (!current()) return;
      setError(err.message || 'Failed to load Gmail');
      setThreads([]);
    } finally {
      if (current()) {
        setLoading(false);
        setThreadsLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    load(null);
  }, [load]);

  const accounts = useMemo(() => linkedGoogleAccounts(status), [status]);
  const sendAccounts = accounts.filter((a) => hasGmailSendScope(a));
  const defaultAccount = defaultGoogleAccount(accounts);
  // Each readable account rates its own inbox, so a view shows the Important
  // sections of the inboxes it includes.
  const importantAccounts = accounts.filter(
    (a) => hasGmailReadScope(a) && (inbox === ALL_INBOXES || inbox === a.accountId),
  );
  const multiAccount = accounts.length > 1;
  const pinnedKeys = new Set(
    importantAccounts.flatMap((a) =>
      (pinned[a.accountId] ?? []).map((t) => pinKey(a.accountId, t.threadId)),
    ),
  );
  const composeAccountId =
    sendAccounts.find((a) => a.accountId === inbox)?.accountId ??
    (defaultAccount && hasGmailSendScope(defaultAccount)
      ? defaultAccount.accountId
      : (sendAccounts[0]?.accountId ?? ''));
  const threadOwner = openThread
    ? (accounts.find((a) => a.accountId === (openThread.accountId ?? '')) ?? null)
    : null;
  const canReply = !!threadOwner && hasGmailSendScope(threadOwner);

  const selectInbox = (next: string) => {
    if (next === inbox) return;
    setInbox(next);
    inboxRef.current = next;
    setThreads([]);
    load(next);
  };

  const connect = async (accountId?: string) => {
    try {
      await openGmailOAuth({ apiClient: api, openURL: Linking.openURL, accountId });
    } catch (err: any) {
      Alert.alert('Gmail', err.message || 'Failed to start Google consent');
    }
  };

  /**
   * Open a thread, or (`refresh`) reload the one already open. Opening starts
   * a new conversation, which retires any reply, capture, or detail load still
   * in flight for the previous one.
   */
  const openThreadDetail = async (thread: any, { refresh = false }: { refresh?: boolean } = {}) => {
    if (!thread?.id) return;
    if (!refresh) {
      conversationRef.current += 1;
      setReplying(false);
      setCapturing(false);
      setCaptured(false);
      setReplyError(null);
    }
    // A detail response commits only if it is the newest request AND its
    // conversation is still open: closing the modal or opening another thread
    // retires it, as does a later reload of the same thread.
    const request = ++detailRef.current;
    const conversation = conversationRef.current;
    const current = () => request === detailRef.current && conversation === conversationRef.current;
    const owner = {
      accountId: thread.accountId ?? '',
      accountEmail: thread.accountEmail ?? '',
    };
    if (!refresh) {
      setOpenThread({ id: thread.id, subject: '', ...owner });
      setThreadVisible(true);
      setThreadMessages([]);
    }
    setThreadError(null);
    setThreadLoading(true);
    try {
      const body = await api.getGoogleGmailThread(thread.id, {
        format: 'full',
        account: owner.accountId || undefined,
      });
      if (!current()) return;
      const messages = body.messages || [];
      const subject = messages.find((m: any) => m.subject)?.subject || '';
      setThreadMessages(messages);
      setOpenThread({ id: thread.id, subject, ...owner });
    } catch (err: any) {
      if (current()) setThreadError(err.message || 'Failed to load thread');
    } finally {
      if (current()) setThreadLoading(false);
    }
  };

  const captureThread = async () => {
    if (!openThread) return;
    const first =
      threadMessages.find((m: any) => m.subject || m.from || m.snippet) || threadMessages[0];
    const conversation = conversationRef.current;
    const current = () => conversation === conversationRef.current;
    setCapturing(true);
    try {
      await api.createTodo(
        buildEmailTodoDraft({
          threadId: openThread.id,
          messageId: first?.id ?? null,
          subject: first?.subject ?? openThread.subject,
          from: first?.from ?? null,
          snippet: first?.snippet ?? null,
        }),
      );
      if (current()) setCaptured(true);
    } catch (err: any) {
      Alert.alert('Todos', err.message || 'Failed to add to todos');
    } finally {
      if (current()) setCapturing(false);
    }
  };

  // Single handoff path: dismiss the thread modal, and only once its native
  // dismissal has COMPLETED, open whatever comes next (ticket picker / session
  // picker / nothing). This is the root fix for the "present a modal over a
  // still-dismissing modal" class — every thread-originated transition goes
  // through it, so two native Modals are never on screen at once and the next
  // modal never races the dismissal animation.
  const requestThreadDismiss = (
    handoff:
      | { kind: 'session'; seed: { label: string; seed: string } }
      | { kind: 'ticket'; draft: CaptureCardDraft }
      | null,
  ) => {
    pendingThreadHandoffRef.current = handoff;
    conversationRef.current += 1;
    setThreadVisible(false);
    // iOS fires the Modal's onDismiss after the dismissal transition; wait for
    // it (finishThreadDismiss). Other platforms have no present-over-dismiss
    // restriction and no onDismiss, so complete the handoff synchronously.
    if (Platform.OS !== 'ios') finishThreadDismiss();
  };

  const finishThreadDismiss = () => {
    const handoff = pendingThreadHandoffRef.current;
    pendingThreadHandoffRef.current = null;
    setOpenThread(null);
    if (handoff?.kind === 'session') setSessionSeed(handoff.seed);
    else if (handoff?.kind === 'ticket') setTicketDraft(handoff.draft);
  };

  const captureThreadToTicket = () => {
    if (!openThread) return;
    const first =
      threadMessages.find((m: any) => m.subject || m.from || m.snippet) || threadMessages[0];
    requestThreadDismiss({
      kind: 'ticket',
      draft: buildEmailCardDraft({
        threadId: openThread.id,
        messageId: first?.id ?? null,
        subject: first?.subject ?? openThread.subject,
        from: first?.from ?? null,
        snippet: first?.snippet ?? null,
      }),
    });
  };

  const startSessionFromThread = () => {
    if (!openThread) return;
    const seed = buildThreadSessionSeed(openThread, threadMessages);
    if (!seed) return;
    requestThreadDismiss({ kind: 'session', seed });
  };

  // A reply always leaves from the account that owns the thread.
  const sendReply = async (text: string): Promise<boolean> => {
    if (!openThread || !threadOwner) return false;
    const body = buildGmailReplyBody({
      threadId: openThread.id,
      messages: threadMessages,
      accountEmail: threadOwner.email,
      text,
    });
    if (!body) {
      setReplyError('Could not find who to reply to in this thread.');
      return false;
    }
    const thread = openThread;
    const conversation = conversationRef.current;
    const current = () => conversation === conversationRef.current;
    setReplying(true);
    setReplyError(null);
    try {
      await api.sendGoogleGmailMessage(body, { account: googleAccountParam(threadOwner) });
      // The reply went out either way; only refresh the thread if it is still
      // the one on screen, so a finished send can't pull a closed thread back.
      if (!current()) return false;
      setReplying(false);
      await openThreadDetail(thread, { refresh: true });
      return current();
    } catch (err: any) {
      if (current()) setReplyError(err.message || 'Failed to send reply');
      return false;
    } finally {
      if (current()) setReplying(false);
    }
  };

  const send = async (form: any, accountId: string) => {
    const session = composeRef.current;
    const current = () => session === composeRef.current;
    setSending(true);
    setComposeError(null);
    try {
      await api.sendGoogleGmailMessage(buildSendBody(form), { account: accountId || undefined });
      // Sent either way; only close the compose window this send came from.
      if (current()) setCompose(false);
      await load(inboxRef.current);
    } catch (err: any) {
      if (current()) setComposeError(err.message || 'Failed to send message');
    } finally {
      if (current()) setSending(false);
    }
  };

  return (
    <SafeAreaView style={styles.screen}>
      <View style={styles.topBar}>
        <TouchableOpacity onPress={sidebar?.toggleSidebar} style={styles.menuButton}>
          <Text style={styles.menuButtonText}>☰</Text>
        </TouchableOpacity>
        <Text style={styles.topBarTitle}>Gmail</Text>
      </View>
      <GmailContent
        loading={loading}
        threadsLoading={threadsLoading}
        error={error}
        status={status}
        threads={threads}
        onRefresh={() => load(inbox)}
        onConnect={() => connect(defaultAccount?.accountId || undefined)}
        inbox={inbox}
        onSelectInbox={selectInbox}
        onEnableAccount={(accountId: string) => connect(accountId)}
        onOpenSettings={() => navigation.navigate('Settings', CONNECTIONS_SETTINGS_PARAMS)}
        onCompose={() => setCompose(true)}
        onOpenThread={openThreadDetail}
        pinnedKeys={pinnedKeys}
        importantSection={
          importantAccounts.length ? (
            <>
              {importantAccounts.map((a) => (
                <GmailImportantSection
                  key={a.accountId || 'default'}
                  account={a.accountId || undefined}
                  accountLabel={multiAccount ? a.email : undefined}
                  onOpenThread={(id) =>
                    openThreadDetail({ id, accountId: a.accountId, accountEmail: a.email })
                  }
                  onPinnedChange={(pins) => setPinnedFor(a.accountId, pins)}
                />
              ))}
            </>
          ) : null
        }
      />
      {composeOpen ? (
        <ComposeModal
          accounts={sendAccounts}
          initialAccountId={composeAccountId}
          saving={sending}
          error={composeError}
          onClose={() => setCompose(false)}
          onSend={send}
        />
      ) : null}
      {openThread ? (
        <ThreadModal
          // One instance per conversation, so a reply draft never carries
          // over to another thread.
          key={`${openThread.accountId ?? ''}:${openThread.id}`}
          visible={threadVisible}
          loading={threadLoading}
          error={threadError}
          subject={openThread.subject}
          messages={threadMessages}
          capturing={capturing}
          captured={captured}
          onCapture={captureThread}
          onTicket={captureThreadToTicket}
          onStartSession={startSessionFromThread}
          onClose={() => requestThreadDismiss(null)}
          onDismiss={finishThreadDismiss}
          accountEmail={threadOwner?.email}
          canReply={canReply}
          replying={replying}
          replyError={replyError}
          onReply={sendReply}
        />
      ) : null}
      {ticketDraft ? (
        <CaptureToTicketModal draft={ticketDraft} onClose={() => setTicketDraft(null)} />
      ) : null}
      {sessionSeed ? (
        <StartSessionModal
          contextLabel={sessionSeed.label}
          seedMessage={sessionSeed.seed}
          defaultName={sessionSeed.label}
          onClose={() => setSessionSeed(null)}
          onStarted={(session: any) => {
            if (session?.agent_id && session?.id) {
              setActiveAgentId(session.agent_id);
              setActiveSessionId(session.id);
              navigation?.navigate?.('Chat');
            }
          }}
        />
      ) : null}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.gray950 },
  switcher: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 12 },
  switcherChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderWidth: 1,
    borderColor: colors.gray700,
    backgroundColor: colors.gray900,
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 5,
    maxWidth: '100%',
  },
  switcherChipActive: { borderColor: colors.blue400, backgroundColor: colors.gray800 },
  switcherText: { color: colors.gray200, fontSize: 12, flexShrink: 1 },
  switcherEnable: { color: colors.blue300, fontSize: 12, fontWeight: '600' },
  accountDot: { width: 8, height: 8, borderRadius: 4 },
  replyBox: { marginTop: 8 },
  replyInput: { minHeight: 70, textAlignVertical: 'top' },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: 1,
    borderBottomColor: colors.gray800,
  },
  menuButton: { padding: 8, marginRight: 8 },
  menuButtonText: { color: colors.gray300, fontSize: 20 },
  topBarTitle: { color: colors.white, fontSize: 18, fontWeight: '700' },
  content: { flex: 1, padding: 16 },
  centerCard: {
    margin: 16,
    padding: 18,
    borderWidth: 1,
    borderColor: colors.gray800,
    backgroundColor: colors.gray900,
    borderRadius: 8,
    alignItems: 'center',
    gap: 8,
  },
  muted: { color: colors.gray400, fontSize: 13 },
  headerRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 12,
    marginBottom: 16,
  },
  kicker: { color: colors.blue300, fontSize: 11, textTransform: 'uppercase', fontWeight: '700' },
  title: { color: colors.white, fontSize: 26, fontWeight: '700' },
  headerActions: { flexDirection: 'row', gap: 8 },
  primaryButton: {
    backgroundColor: colors.blue600,
    paddingHorizontal: 12,
    paddingVertical: 9,
    borderRadius: 8,
    alignSelf: 'flex-start',
  },
  primaryButtonText: { color: colors.white, fontSize: 13, fontWeight: '700' },
  secondaryButton: {
    borderWidth: 1,
    borderColor: colors.gray700,
    paddingHorizontal: 12,
    paddingVertical: 9,
    borderRadius: 8,
  },
  secondaryButtonText: { color: colors.gray300, fontSize: 13, fontWeight: '600' },
  disabledButton: { opacity: 0.5 },
  errorText: { color: colors.red400, fontSize: 12, marginBottom: 10 },
  emptyCard: {
    borderWidth: 1,
    borderColor: colors.gray800,
    backgroundColor: colors.gray900,
    borderRadius: 8,
    padding: 18,
    gap: 10,
  },
  emptyTitle: { color: colors.white, fontSize: 18, fontWeight: '700' },
  emptyBody: { color: colors.gray400, fontSize: 13, lineHeight: 19 },
  threadCard: {
    borderWidth: 1,
    borderColor: colors.gray800,
    backgroundColor: colors.gray900,
    borderRadius: 8,
    padding: 14,
    marginBottom: 10,
  },
  threadSnippet: { color: colors.gray200, fontSize: 14 },
  messageCard: {
    borderWidth: 1,
    borderColor: colors.gray800,
    backgroundColor: colors.gray950,
    borderRadius: 8,
    padding: 12,
    marginBottom: 10,
  },
  messageFrom: { color: colors.gray200, fontSize: 13, fontWeight: '700' },
  messageMeta: { color: colors.gray500, fontSize: 11, marginTop: 2 },
  messageBody: { color: colors.gray200, fontSize: 13, marginTop: 8, lineHeight: 18 },
  modalBackdrop: {
    flex: 1,
    backgroundColor: colors.black60,
    justifyContent: 'center',
    padding: 16,
  },
  modalCard: {
    maxHeight: '90%',
    borderRadius: 8,
    backgroundColor: colors.gray900,
    borderWidth: 1,
    borderColor: colors.gray700,
    padding: 16,
  },
  modalTitle: { color: colors.white, fontSize: 18, fontWeight: '700', marginBottom: 14 },
  threadHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginBottom: 14,
  },
  captureButton: {
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  captureButtonText: { color: colors.blue300, fontSize: 12, fontWeight: '600' },
  inputLabel: { color: colors.gray400, fontSize: 12, marginBottom: 6, marginTop: 8 },
  input: {
    color: colors.white,
    borderWidth: 1,
    borderColor: colors.gray700,
    backgroundColor: colors.gray950,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 9,
  },
  textArea: { minHeight: 120, textAlignVertical: 'top' },
  modalActions: { flexDirection: 'row', justifyContent: 'flex-end', gap: 8, marginTop: 16 },
});

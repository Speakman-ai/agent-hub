import React, { useCallback, useEffect, useRef, useState } from 'react';
import { StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import type { SlackDraftWire } from '@shared/utils/slackInbox';
import { useApp } from '../context/AppContext';
import { api } from '../utils/api';
import { colors } from '../theme/colors';

function DraftCard({ draft, onSettled }: { draft: SlackDraftWire; onSettled: () => void }) {
  const [text, setText] = useState(draft.text);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const sending = busy || draft.status === 'sending';
  const unconfirmed = draft.status === 'unconfirmed';
  const trimmed = text.trim();

  const run = async (call: () => Promise<unknown>) => {
    setBusy(true);
    setError('');
    try {
      await call();
    } catch (err: any) {
      setError(err?.message || 'Request failed');
    } finally {
      setBusy(false);
      onSettled();
    }
  };

  return (
    <View style={styles.card} testID={`slack-draft-${draft.id}`}>
      <Text style={styles.title}>
        {unconfirmed ? 'Slack reply not confirmed' : 'Slack reply awaiting your approval'}
        {` · ${draft.channelName ?? draft.channelId} (${draft.teamName})`}
        {draft.threadTs ? ', in thread' : ''}
      </Text>
      <TextInput
        value={text}
        onChangeText={setText}
        editable={!sending}
        multiline
        accessibilityLabel="Slack reply"
        style={styles.input}
      />
      {error || draft.error ? <Text style={styles.error}>{error || draft.error}</Text> : null}
      <View style={styles.row}>
        <TouchableOpacity
          disabled={sending || !trimmed}
          onPress={() =>
            void run(() =>
              api.approveSlackDraft(
                draft.id,
                draft.revision,
                trimmed === draft.text ? undefined : trimmed,
              ),
            )
          }
          style={styles.approve}
          testID={`slack-draft-approve-${draft.id}`}
        >
          <Text style={styles.approveText}>
            {sending ? 'Sending' : unconfirmed ? 'Send again' : 'Approve and send'}
          </Text>
        </TouchableOpacity>
        <TouchableOpacity
          disabled={sending}
          onPress={() => void run(() => api.discardSlackDraft(draft.id, draft.revision))}
          testID={`slack-draft-discard-${draft.id}`}
        >
          <Text style={styles.link}>Discard</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

/** Slack replies agents wrote that still need the owner. Renders nothing when there are none. */
export default function SlackDrafts({
  sessionId,
  connectionId,
}: {
  sessionId?: string;
  connectionId?: string;
}) {
  const { slackDraftBump, connected } = useApp() as any;
  const [drafts, setDrafts] = useState<SlackDraftWire[]>([]);
  const [failed, setFailed] = useState(false);
  const seq = useRef(0);

  const reload = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const body = await api.listSlackDrafts(sessionId);
      if (mine !== seq.current) return;
      setDrafts(body?.drafts ?? []);
      setFailed(false);
    } catch {
      if (mine === seq.current) setFailed(true);
    }
  }, [sessionId]);

  useEffect(() => {
    setDrafts([]);
  }, [sessionId]);

  useEffect(() => {
    void reload();
    return () => {
      seq.current++;
    };
  }, [reload, slackDraftBump, connected]);

  const shown = drafts.filter((d) => !connectionId || d.connectionId === connectionId);
  if (!shown.length && !failed) return null;
  return (
    <View style={styles.list}>
      {failed ? (
        <TouchableOpacity onPress={() => void reload()}>
          <Text style={styles.error}>
            Could not load Slack replies awaiting approval. Tap to retry.
          </Text>
        </TouchableOpacity>
      ) : null}
      {shown.map((d) => (
        <DraftCard key={`${d.id}:${d.text}`} draft={d} onSettled={() => void reload()} />
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  list: { gap: 8, padding: 10 },
  card: {
    borderWidth: 1,
    borderColor: colors.amber400,
    borderRadius: 8,
    padding: 10,
    gap: 8,
    backgroundColor: colors.gray900,
  },
  title: { color: colors.amber400, fontSize: 12, fontWeight: '600' },
  input: {
    color: colors.gray100,
    borderWidth: 1,
    borderColor: colors.gray800,
    borderRadius: 6,
    padding: 8,
    maxHeight: 160,
  },
  error: { color: colors.red400, fontSize: 12 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 16 },
  approve: {
    backgroundColor: '#0284c7',
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  approveText: { color: '#fff', fontSize: 13, fontWeight: '600' },
  link: { color: colors.sky300, fontSize: 13 },
});

import React, { useMemo, useState } from 'react';
import { View, Text, Pressable, StyleSheet } from 'react-native';
import {
  PROACTIVE_MESSAGE_ITEM_ACTION_LABELS,
  type ProactiveMessageItem,
} from '@shared/utils/proactiveChannelMessage';
import type { ProactiveOfferAction } from '@shared/utils/serverAgentProactive';
import { api } from '../utils/api';
import { colors } from '../theme/colors';
import {
  proactiveItemAfterAction,
  proactiveItemButtons,
  itemWithLocalOverride,
  proactiveItemStatusText,
  proactiveMetadataOf,
} from '../utils/channelsShell';

/**
 * Per-item actions under a proactive assistant message: Start, Not now, and
 * Don't message me about this again. The message body already lists the
 * items; this adds the buttons. Server updates arrive as new message
 * metadata (`server_agent_proactive_message`).
 */
export default function ProactiveMessageItems({
  message,
  onOpenSession,
}: {
  message: any;
  onOpenSession?: (agentId: string, sessionId: string) => void;
}) {
  const meta = useMemo(() => proactiveMetadataOf(message), [message]);
  const [local, setLocal] = useState<Record<string, ProactiveMessageItem>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (!meta || meta.items.length === 0) return null;

  const act = async (item: ProactiveMessageItem, action: ProactiveOfferAction) => {
    setBusy(item.offerId);
    setError(null);
    try {
      const res = (await api.actOnServerAgentOffer(item.offerId, action)) as {
        retiredOfferIds?: string[];
      };
      const settled = new Set([item.offerId, ...(res?.retiredOfferIds ?? [])]);
      setLocal((current) => {
        const next = { ...current };
        for (const it of meta.items) {
          if (settled.has(it.offerId)) next[it.offerId] = proactiveItemAfterAction(it, action);
        }
        return next;
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update this.');
    } finally {
      setBusy(null);
    }
  };

  // Following the session link means the user is handling it, so an open
  // item closes. Navigation never waits on the close. An item without an
  // agent (the server could not resolve one) looks it up from the session row.
  const openLinkedSession = async (item: ProactiveMessageItem) => {
    const sessionId = item.sessionId;
    if (!sessionId || !onOpenSession) return;
    let agentId = item.agentId;
    if (!agentId) {
      try {
        const row = (await api.getSession(sessionId)) as { agent_id?: unknown } | null;
        agentId = typeof row?.agent_id === 'string' && row.agent_id ? row.agent_id : null;
      } catch {
        agentId = null;
      }
      if (!agentId) {
        setError('That session is no longer available.');
        return;
      }
    }
    if (item.status === 'open' && busy !== item.offerId) void act(item, 'open');
    onOpenSession(agentId, sessionId);
  };

  return (
    <View testID={`proactive-items-${message.id}`} style={styles.wrap}>
      {meta.items.map((serverItem) => {
        const override = local[serverItem.offerId];
        const item = itemWithLocalOverride(serverItem, override);
        const buttons = proactiveItemButtons(item);
        const statusText = proactiveItemStatusText(item);
        return (
          <View key={item.offerId} testID={`proactive-item-${item.offerId}`} style={styles.item}>
            <Text style={styles.title} numberOfLines={2}>
              {item.title}
            </Text>
            {item.sessionId && onOpenSession ? (
              <Pressable
                testID={`proactive-item-open-session-${item.offerId}`}
                accessibilityRole="link"
                accessibilityLabel={PROACTIVE_MESSAGE_ITEM_ACTION_LABELS.open}
                onPress={() => void openLinkedSession(item)}
              >
                <Text style={styles.link}>{PROACTIVE_MESSAGE_ITEM_ACTION_LABELS.open}</Text>
              </Pressable>
            ) : null}
            {statusText ? (
              <Text testID={`proactive-item-status-${item.offerId}`} style={styles.status}>
                {statusText}
              </Text>
            ) : (
              <View style={styles.buttons}>
                {buttons.map((button) => (
                  <Pressable
                    key={button.action}
                    testID={`proactive-item-${button.action}-${item.offerId}`}
                    accessibilityRole="button"
                    accessibilityLabel={button.label}
                    disabled={busy === item.offerId}
                    onPress={() => void act(item, button.action)}
                    style={[
                      styles.button,
                      button.action === 'accept' && styles.primary,
                      busy === item.offerId && styles.disabled,
                    ]}
                  >
                    <Text
                      style={[styles.buttonText, button.action === 'accept' && styles.primaryText]}
                    >
                      {button.label}
                    </Text>
                  </Pressable>
                ))}
              </View>
            )}
          </View>
        );
      })}
      {error ? <Text style={styles.error}>{error}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { paddingHorizontal: 16, paddingBottom: 8, gap: 8 },
  item: {
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.gray800,
    backgroundColor: colors.gray900,
    padding: 10,
    gap: 6,
  },
  title: { color: colors.gray100, fontSize: 13, fontWeight: '600' },
  status: { color: colors.gray500, fontSize: 12 },
  link: { color: colors.blue400, fontSize: 12, fontWeight: '600' },
  buttons: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  button: {
    borderRadius: 999,
    borderWidth: 1,
    borderColor: colors.gray700,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  primary: { backgroundColor: colors.blue600, borderColor: colors.blue600 },
  disabled: { opacity: 0.5 },
  buttonText: { color: colors.gray200, fontSize: 12, fontWeight: '600' },
  primaryText: { color: colors.white },
  error: { color: colors.red400, fontSize: 12 },
});

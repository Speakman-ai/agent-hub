import React, { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import {
  CHROME_CONNECT_REQUESTED_EVENT,
  CHROME_CONNECT_RESOLVED_EVENT,
  INITIAL_CHROME_CONNECT_CARD,
  chromeConnectCardPolls,
  chromeConnectHubUrl,
  chromeConnectSteps,
  isTerminalChromeConnectError,
  reduceChromeConnectCard,
} from '@shared/utils/chromeConnect';
import { api } from '../utils/api';
import { getServerBaseUrl } from '../utils/config';
import { chromeConnectEvents } from '../utils/chromeConnectEvents';
import { colors } from '../theme/colors';

/** How often an open card rechecks whether the owner's Chrome connected. */
export const CHROME_CONNECT_POLL_MS = 5_000;

/**
 * "Connect your Chrome" above the chat composer (web `ChromeConnectCard`
 * parity). The agent's turn is parked until the session owner's Chrome
 * extension dials in to the Hub; the card closes when the server says the
 * wait ended. The server does not replay a request event the socket missed,
 * so the card rereads its state whenever the socket (re)connects.
 */
export default function ChromeConnectCard({
  sessionId,
  wsConnected = true,
}: {
  sessionId: string | null;
  wsConnected?: boolean;
}) {
  const [state, dispatch] = useReducer(reduceChromeConnectCard, INITIAL_CHROME_CONNECT_CARD);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ sessionId: string; text: string } | null>(null);
  const seq = useRef(0);
  const current = useRef(sessionId);
  current.current = sessionId;

  const load = useCallback(async () => {
    const mine = ++seq.current;
    if (!sessionId) return;
    try {
      const data = await api.getChromeConnect(sessionId);
      if (mine === seq.current) dispatch({ type: 'loaded', sessionId, data });
    } catch (err) {
      if (mine !== seq.current) return;
      dispatch({ type: 'failed', sessionId, terminal: isTerminalChromeConnectError(err) });
    }
  }, [sessionId]);

  useEffect(() => {
    dispatch({ type: 'session', sessionId });
    void load();
  }, [sessionId, load]);

  const wasConnected = useRef(wsConnected);
  useEffect(() => {
    if (wsConnected && !wasConnected.current) void load();
    wasConnected.current = wsConnected;
  }, [wsConnected, load]);

  useEffect(
    () =>
      chromeConnectEvents.subscribe((data) => {
        if (!sessionId || data.sessionId !== sessionId) return;
        if (data.type === CHROME_CONNECT_RESOLVED_EVENT && typeof data.requestId === 'string') {
          seq.current++;
          dispatch({ type: 'ended', sessionId, requestId: data.requestId });
        } else if (data.type === CHROME_CONNECT_REQUESTED_EVENT) {
          void load();
        }
      }),
    [sessionId, load],
  );

  const polls = !!sessionId && state.sessionId === sessionId && chromeConnectCardPolls(state);
  useEffect(() => {
    if (!polls) return;
    const timer = setInterval(() => void load(), CHROME_CONNECT_POLL_MS);
    return () => clearInterval(timer);
  }, [polls, load]);

  const data = sessionId && state.sessionId === sessionId ? state.data : null;
  const request = data?.request ?? null;
  if (!sessionId || !request) return null;

  const hubUrl = chromeConnectHubUrl(data, getServerBaseUrl() || 'this Hub');
  const cancel = async () => {
    // Bound to the session and request pressed, so an answer arriving after
    // a session switch touches only that request.
    const target = { sessionId, requestId: request.requestId };
    setBusy(true);
    setError(null);
    try {
      await api.cancelChromeConnect(target.sessionId, target.requestId);
      dispatch({ type: 'ended', ...target });
    } catch (err) {
      if (current.current === target.sessionId) {
        setError({
          sessionId: target.sessionId,
          text: err instanceof Error ? err.message : 'Could not cancel.',
        });
        void load();
      }
    } finally {
      setBusy(false);
    }
  };
  const errorText = error?.sessionId === sessionId ? error.text : null;

  return (
    <View style={styles.container} testID="chrome-connect-card">
      <View style={styles.card} accessibilityRole="alert">
        <Text style={styles.heading}>Connect your Chrome</Text>
        {request.reason ? (
          <Text style={styles.details}>The agent wants your own Chrome: {request.reason}</Text>
        ) : null}
        <Text style={styles.details}>On the computer where you use Chrome:</Text>
        {chromeConnectSteps(hubUrl).map((step, i) => (
          <Text key={step} style={styles.step}>
            {i + 1}. {step}
          </Text>
        ))}
        <View style={styles.status} testID="chrome-connect-status">
          {data?.connected ? (
            <Text style={styles.statusText}>Your Chrome is connected. Resuming the agent.</Text>
          ) : (
            <>
              <ActivityIndicator size="small" color={colors.white} />
              <Text style={styles.statusText}>Waiting for your Chrome to connect.</Text>
            </>
          )}
        </View>
        {errorText ? <Text style={styles.error}>{errorText}</Text> : null}
        <TouchableOpacity
          style={styles.cancel}
          onPress={cancel}
          disabled={busy}
          accessibilityRole="button"
          testID="chrome-connect-cancel"
        >
          <Text style={styles.cancelText}>Cancel</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { paddingHorizontal: 12, paddingTop: 8 },
  card: {
    gap: 6,
    borderWidth: 1,
    borderColor: 'rgba(2, 132, 199, 0.5)',
    backgroundColor: 'rgba(8, 47, 73, 0.4)',
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  heading: { color: '#E0F2FE', fontSize: 14, fontWeight: '600' },
  details: { color: 'rgba(224, 242, 254, 0.85)', fontSize: 12 },
  step: { color: 'rgba(224, 242, 254, 0.9)', fontSize: 12 },
  status: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  statusText: { color: '#BAE6FD', fontSize: 12 },
  error: { color: '#FCA5A5', fontSize: 12 },
  cancel: {
    alignSelf: 'flex-start',
    borderWidth: 1,
    borderColor: 'rgba(3, 105, 161, 0.6)',
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  cancelText: { color: '#E0F2FE', fontSize: 12 },
});

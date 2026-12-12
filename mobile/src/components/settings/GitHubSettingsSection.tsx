import React, { useState, useEffect, useRef } from 'react';
import { View, Text, TextInput, TouchableOpacity, StyleSheet, Alert, Linking } from 'react-native';
import {
  githubDeviceOutcomeMessage,
  waitForGithubDeviceApproval,
  type GithubDeviceStart,
} from '@shared/utils/githubDeviceFlow';
import { api } from '../../utils/api';
import { copyToClipboard } from '../../utils/clipboard';
import { signInWithGithub } from '../../utils/oauthSignIn';
import { colors } from '../../theme/colors';
export default function GitHubSettingsSection() {
  const [status, setStatus] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [connecting, setConnecting] = useState(false);
  const [deviceFlow, setDeviceFlow] = useState<GithubDeviceStart | null>(null);
  const [ghLogin, setGhLogin] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const flowIdRef = useRef<string | null>(null);
  // Stopping the local wait is not enough: a poll already at the server could
  // still store the token, so tell the server the flow is dead.
  const stopFlow = () => {
    abortRef.current?.abort();
    const flowId = flowIdRef.current;
    flowIdRef.current = null;
    if (flowId) api.cancelGithubDeviceSignIn(flowId).catch(() => {});
  };

  useEffect(() => () => stopFlow(), []);
  useEffect(() => {
    if (!status?.ghCliImportAvailable || status?.connected) return;
    let cancelled = false;
    api
      .getGithubCliLogin()
      .then((r) => {
        if (!cancelled) setGhLogin(r.available ? r.login : null);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [status?.ghCliImportAvailable, status?.connected]);
  const load = async () => {
    setLoading(true);
    try {
      const data = await api.getGithubAuthStatus();
      setStatus(data);
    } catch {
      setStatus(null);
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => {
    load();
  }, []);
  const handleDeviceSignIn = async () => {
    stopFlow();
    const controller = new AbortController();
    abortRef.current = controller;
    setConnecting(true);
    try {
      const start = await api.startGithubDeviceSignIn();
      // Cancelled or replaced while the start request was in flight.
      if (controller.signal.aborted) {
        api.cancelGithubDeviceSignIn(start.flowId).catch(() => {});
        return;
      }
      flowIdRef.current = start.flowId;
      setDeviceFlow(start);
      const outcome = await waitForGithubDeviceApproval({
        start,
        signal: controller.signal,
        poll: (flowId) => api.pollGithubDeviceSignIn(flowId),
      });
      if (controller.signal.aborted) return;
      flowIdRef.current = null;
      setDeviceFlow(null);
      const message = githubDeviceOutcomeMessage(outcome);
      if (outcome.status === 'connected') await load();
      else if (message) Alert.alert('GitHub sign-in', message);
    } catch (err: any) {
      if (controller.signal.aborted) return;
      setDeviceFlow(null);
      Alert.alert('Error', err?.message || 'Failed to start GitHub sign-in');
    } finally {
      if (abortRef.current === controller) setConnecting(false);
    }
  };
  const cancelDeviceSignIn = () => {
    stopFlow();
    setDeviceFlow(null);
    setConnecting(false);
  };
  const openGithubWithCode = async (flow: GithubDeviceStart) => {
    await copyToClipboard(flow.userCode);
    await Linking.openURL(flow.verificationUri);
  };
  const handleUseGhLogin = async () => {
    setConnecting(true);
    try {
      await api.importGithubCliLogin();
      await load();
    } catch (err: any) {
      Alert.alert('Error', err?.message || 'Failed to use the GitHub CLI login');
    } finally {
      setConnecting(false);
    }
  };
  const [showToken, setShowToken] = useState(false);
  const [tokenInput, setTokenInput] = useState('');
  const handleSaveToken = async () => {
    const token = tokenInput.trim();
    if (!token) return;
    setConnecting(true);
    try {
      await api.connectGithubToken(token);
      setTokenInput('');
      setShowToken(false);
      await load();
    } catch (err: any) {
      Alert.alert('Error', err?.message || 'Failed to save the token');
    } finally {
      setConnecting(false);
    }
  };
  const handleConnect = async () => {
    if (status?.deviceFlowAvailable) return handleDeviceSignIn();
    setConnecting(true);
    try {
      const outcome = await signInWithGithub();
      if (outcome.ok) {
        await load();
      } else if (!outcome.cancelled) {
        Alert.alert('GitHub sign-in failed', 'The sign-in did not complete. Please try again.');
      }
    } catch (err: any) {
      Alert.alert('Error', err?.message || 'Failed to start GitHub sign-in');
    } finally {
      setConnecting(false);
    }
  };
  const handleDisconnect = () => {
    Alert.alert('Disconnect GitHub?', 'Agents will lose GitHub API access until reconnected.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Disconnect',
        style: 'destructive',
        onPress: async () => {
          try {
            await api.disconnectGithub();
            await load();
          } catch (err: any) {
            Alert.alert('Error', err.message || 'Failed to disconnect');
          }
        },
      },
    ]);
  };
  if (loading) return <Text style={styles.muted}>Loading…</Text>;
  const connected = status?.connected;
  // Web OAuth needs a client secret on the server; device flow needs only a
  // client ID. With neither, Connect GitHub cannot work, so offer the token.
  const canSignIn = !!status?.deviceFlowAvailable || status?.serverConfigured === true;
  const tokenOpen = showToken || (!canSignIn && !ghLogin);
  return (
    <View style={styles.container}>
      <Text style={styles.title}>GitHub</Text>
      <Text style={styles.hint}>
        Your GitHub account, used when agents open pull requests or read repos for you.
      </Text>
      <View style={styles.card}>
        <Text style={styles.statusLabel}>Status</Text>
        <Text style={[styles.statusValue, connected ? styles.connected : styles.disconnected]}>
          {connected ? `Connected as ${status.login || 'user'}` : 'Not connected'}
        </Text>
      </View>
      {connected ? (
        <TouchableOpacity style={styles.dangerButton} onPress={handleDisconnect}>
          <Text style={styles.dangerText}>Disconnect</Text>
        </TouchableOpacity>
      ) : deviceFlow ? (
        <View style={styles.card} testID="github-device-code">
          <Text style={styles.statusLabel}>Enter this code on GitHub to finish signing in.</Text>
          <Text style={styles.userCode} selectable>
            {deviceFlow.userCode}
          </Text>
          <TouchableOpacity
            style={styles.primaryButton}
            onPress={() => openGithubWithCode(deviceFlow)}
          >
            <Text style={styles.primaryText}>Copy code and open GitHub</Text>
          </TouchableOpacity>
          <TouchableOpacity style={styles.secondaryButton} onPress={cancelDeviceSignIn}>
            <Text style={styles.secondaryText}>Cancel</Text>
          </TouchableOpacity>
          <Text style={styles.hint}>Waiting for you to approve on GitHub…</Text>
        </View>
      ) : (
        <>
          {ghLogin && (
            <TouchableOpacity
              style={[styles.primaryButton, connecting && styles.primaryButtonDisabled]}
              onPress={handleUseGhLogin}
              disabled={connecting}
            >
              <Text style={styles.primaryText}>Continue as @{ghLogin}</Text>
            </TouchableOpacity>
          )}
          {canSignIn && (
            <TouchableOpacity
              style={[
                ghLogin ? styles.secondaryButton : styles.primaryButton,
                connecting && styles.primaryButtonDisabled,
              ]}
              onPress={handleConnect}
              disabled={connecting}
            >
              <Text style={ghLogin ? styles.secondaryText : styles.primaryText}>
                {connecting ? 'Connecting…' : ghLogin ? 'Use another account' : 'Connect GitHub'}
              </Text>
            </TouchableOpacity>
          )}
          {tokenOpen ? (
            <View style={styles.card} testID="github-token-form">
              <Text style={styles.statusLabel}>Personal access token</Text>
              <TextInput
                testID="github-pat-input"
                value={tokenInput}
                onChangeText={setTokenInput}
                placeholder="ghp_… or github_pat_…"
                placeholderTextColor={colors.gray500}
                secureTextEntry
                autoCapitalize="none"
                autoCorrect={false}
                style={styles.tokenInput}
              />
              <Text style={styles.hint}>
                Create one at github.com/settings/tokens with access to your repositories.
              </Text>
              <TouchableOpacity
                style={[
                  styles.primaryButton,
                  (!tokenInput.trim() || connecting) && styles.primaryButtonDisabled,
                ]}
                onPress={handleSaveToken}
                disabled={!tokenInput.trim() || connecting}
              >
                <Text style={styles.primaryText}>{connecting ? 'Saving…' : 'Save token'}</Text>
              </TouchableOpacity>
            </View>
          ) : (
            <TouchableOpacity style={styles.secondaryButton} onPress={() => setShowToken(true)}>
              <Text style={styles.secondaryText}>Use a token instead</Text>
            </TouchableOpacity>
          )}
        </>
      )}
    </View>
  );
}
const styles = StyleSheet.create({
  container: { gap: 10 },
  title: { fontSize: 16, fontWeight: '600', color: colors.white },
  hint: { fontSize: 12, color: colors.gray500, marginBottom: 8 },
  card: {
    backgroundColor: colors.gray900,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: colors.gray800,
    padding: 12,
  },
  statusLabel: { fontSize: 11, color: colors.gray500 },
  statusValue: { fontSize: 14, marginTop: 4 },
  connected: { color: colors.emerald400 },
  disconnected: { color: colors.gray400 },
  primaryButton: {
    backgroundColor: colors.blue600,
    borderRadius: 8,
    padding: 12,
    alignItems: 'center',
  },
  primaryButtonDisabled: { opacity: 0.6 },
  secondaryButton: {
    backgroundColor: colors.gray800,
    borderRadius: 8,
    padding: 12,
    alignItems: 'center',
    marginTop: 8,
  },
  secondaryText: { color: colors.gray200, fontWeight: '600' },
  tokenInput: {
    backgroundColor: colors.gray800,
    borderRadius: 8,
    color: colors.white,
    padding: 10,
    marginVertical: 8,
    fontFamily: 'monospace',
  },
  userCode: {
    fontFamily: 'monospace',
    fontSize: 24,
    letterSpacing: 4,
    color: colors.white,
    textAlign: 'center',
    marginVertical: 12,
  },
  primaryText: { color: colors.white, fontWeight: '600' },
  dangerButton: {
    borderWidth: 1,
    borderColor: colors.red600,
    borderRadius: 8,
    padding: 12,
    alignItems: 'center',
  },
  dangerText: { color: colors.red400, fontWeight: '600' },
  muted: { color: colors.gray500, padding: 16 },
});

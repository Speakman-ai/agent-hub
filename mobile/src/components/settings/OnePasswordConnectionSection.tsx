import React, { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Linking,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { colors } from '../../theme/colors';
import { api } from '../../utils/api';
import { formatDateTime } from '../../utils/time';

export const ONEPASSWORD_SETUP_URL = 'https://www.1password.dev/service-accounts/get-started';

export const INVALID_TOKEN_MESSAGE =
  "That doesn't look like a 1Password service account token. It starts with ops_.";

interface OnePasswordStatus {
  connected: boolean;
  token: string | null;
  signInAddress: string | null;
  email: string | null;
  updatedAt: string | null;
}

export function onePasswordErrorMessage(err: any): string {
  if (err?.code === 'invalid_onepassword_token') return INVALID_TOKEN_MESSAGE;
  return err?.message || 'Something went wrong. Try again.';
}

/**
 * Settings → Account → Connections → 1Password, mirroring the web card. Only the masked
 * token from the server is ever rendered; the typed token is dropped from
 * state as soon as the save succeeds.
 */
export default function OnePasswordConnectionSection() {
  const [status, setStatus] = useState<OnePasswordStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [tokenInput, setTokenInput] = useState('');
  const [replacing, setReplacing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Set synchronously so a second submit in the same frame (Enter twice) is
  // refused before React re-renders with busy=true.
  const inFlight = useRef(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const s = await api.getMyOnePassword();
        if (!cancelled) setStatus(s);
      } catch (err: any) {
        if (!cancelled) setError(onePasswordErrorMessage(err));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const save = async () => {
    const token = tokenInput.trim();
    if (!token || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try {
      const s = await api.putMyOnePassword(token);
      setTokenInput('');
      setReplacing(false);
      setStatus(s);
    } catch (err: any) {
      setError(onePasswordErrorMessage(err));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  const doDisconnect = async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try {
      const s = await api.deleteMyOnePassword();
      setStatus(s);
      setReplacing(false);
      setTokenInput('');
    } catch (err: any) {
      setError(onePasswordErrorMessage(err));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  const disconnect = () => {
    Alert.alert('Disconnect 1Password?', 'Agents in your sessions lose access to it.', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Disconnect', style: 'destructive', onPress: () => void doDisconnect() },
    ]);
  };

  const connected = !!status?.connected;
  const showInput = !connected || replacing;
  const canSave = !busy && tokenInput.trim().length > 0;

  return (
    <View>
      <Text style={styles.providerTitle}>1Password</Text>

      {loading ? (
        <View style={styles.row}>
          <ActivityIndicator size="small" color={colors.gray400} />
          <Text style={styles.hint}>Loading 1Password status…</Text>
        </View>
      ) : (
        <View>
          {connected ? (
            <View style={styles.statusBlock}>
              <Text style={styles.connected}>Connected</Text>
              {status?.signInAddress ? (
                <Text style={styles.detail}>Sign-in address: {status.signInAddress}</Text>
              ) : null}
              {status?.email ? (
                <Text style={styles.detail}>Service account: {status.email}</Text>
              ) : null}
              {status?.token ? (
                <Text style={styles.detail}>
                  Token: <Text style={styles.mono}>{status.token}</Text>
                </Text>
              ) : null}
              {status?.updatedAt ? (
                <Text style={styles.hint}>
                  Updated{' '}
                  {formatDateTime(status.updatedAt, {
                    year: 'numeric',
                    month: 'short',
                    day: 'numeric',
                  })}
                </Text>
              ) : null}
            </View>
          ) : (
            <View>
              <Text style={styles.explainer}>
                Agents in sessions you own can read secrets with the op CLI from the vaults this
                service account can access. You choose those vaults in 1Password.
              </Text>
              <TouchableOpacity
                testID="onepassword-setup-link"
                accessibilityRole="link"
                onPress={() => void Linking.openURL(ONEPASSWORD_SETUP_URL)}
              >
                <Text style={styles.link}>Create a service account</Text>
              </TouchableOpacity>
            </View>
          )}

          {showInput ? (
            <View style={styles.inputBlock}>
              <Text style={styles.fieldLabel}>
                {replacing ? 'New service account token' : 'Service account token'}
              </Text>
              <TextInput
                testID="onepassword-token-input"
                accessibilityLabel="1Password service account token"
                style={styles.input}
                value={tokenInput}
                onChangeText={setTokenInput}
                placeholder="ops_…"
                placeholderTextColor={colors.gray500}
                secureTextEntry
                autoCapitalize="none"
                autoCorrect={false}
                editable={!busy}
              />
              <View style={styles.row}>
                <TouchableOpacity
                  testID="onepassword-save"
                  style={[styles.primaryBtn, !canSave && styles.disabled]}
                  onPress={save}
                  disabled={!canSave}
                >
                  {busy ? <ActivityIndicator size="small" color={colors.white} /> : null}
                  <Text style={styles.primaryBtnText}>Save</Text>
                </TouchableOpacity>
                {replacing ? (
                  <TouchableOpacity
                    testID="onepassword-cancel-replace"
                    style={styles.secondaryBtn}
                    onPress={() => {
                      setReplacing(false);
                      setTokenInput('');
                      setError(null);
                    }}
                    disabled={busy}
                  >
                    <Text style={styles.secondaryBtnText}>Cancel</Text>
                  </TouchableOpacity>
                ) : null}
              </View>
            </View>
          ) : null}

          {connected && !replacing ? (
            <View style={styles.row}>
              <TouchableOpacity
                testID="onepassword-replace"
                style={styles.secondaryBtn}
                onPress={() => {
                  setReplacing(true);
                  setError(null);
                }}
                disabled={busy}
              >
                <Text style={styles.secondaryBtnText}>Replace token</Text>
              </TouchableOpacity>
              <TouchableOpacity
                testID="onepassword-disconnect"
                style={styles.secondaryBtn}
                onPress={disconnect}
                disabled={busy}
              >
                <Text style={styles.dangerText}>Disconnect</Text>
              </TouchableOpacity>
            </View>
          ) : null}
        </View>
      )}

      {error ? (
        <Text testID="onepassword-error" style={styles.error}>
          {error}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  providerTitle: { fontSize: 16, fontWeight: '600', color: colors.white, marginBottom: 8 },
  hint: { fontSize: 12, color: colors.gray500, marginTop: 4 },
  explainer: { fontSize: 13, color: colors.gray400, lineHeight: 18 },
  link: { fontSize: 13, color: colors.blue400, marginTop: 6, textDecorationLine: 'underline' },
  statusBlock: { gap: 2 },
  connected: { fontSize: 14, color: colors.emerald400, fontWeight: '600' },
  detail: { fontSize: 13, color: colors.gray300 },
  mono: { fontFamily: 'Courier' },
  inputBlock: { marginTop: 12 },
  fieldLabel: { fontSize: 12, color: colors.gray400, marginBottom: 6 },
  input: {
    backgroundColor: colors.gray900,
    borderWidth: 1,
    borderColor: colors.gray600,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    color: colors.white,
    fontSize: 13,
    fontFamily: 'Courier',
  },
  row: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 10 },
  primaryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: colors.emerald600,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 8,
  },
  primaryBtnText: { color: colors.white, fontSize: 13, fontWeight: '600' },
  secondaryBtn: {
    backgroundColor: colors.gray700,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 8,
  },
  secondaryBtnText: { color: colors.white, fontSize: 13 },
  dangerText: { color: colors.red400, fontSize: 13 },
  disabled: { opacity: 0.4 },
  error: { fontSize: 12, color: colors.red400, marginTop: 10 },
});

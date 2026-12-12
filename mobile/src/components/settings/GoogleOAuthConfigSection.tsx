import React, { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { colors } from '../../theme/colors';
import { api } from '../../utils/api';

interface GoogleOAuthStatus {
  configured: boolean;
  clientId?: string | null;
  redirectUri?: string | null;
}

/**
 * Account → Connections → Google OAuth App (Admin/Owner only), mirroring the
 * web card: the server-wide OAuth client users connect Google through. The
 * secret is never read back; only the client id and redirect URI are shown.
 */
export default function GoogleOAuthConfigSection() {
  const [status, setStatus] = useState<GoogleOAuthStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState(false);
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setStatus(await api.getGoogleOAuthConfig());
    } catch (err: any) {
      setError(err?.message || String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const save = async () => {
    const cid = clientId.trim();
    const cs = clientSecret.trim();
    if (!cid || !cs || busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.putGoogleOAuthConfig({ clientId: cid, clientSecret: cs });
      setClientId('');
      setClientSecret('');
      setEditing(false);
      await load();
    } catch (err: any) {
      setError(err?.message || String(err));
    } finally {
      setBusy(false);
    }
  };

  const remove = () => {
    Alert.alert(
      'Remove Google OAuth app?',
      'Users will no longer be able to connect Google until it is reconfigured.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Remove',
          style: 'destructive',
          onPress: async () => {
            setBusy(true);
            setError(null);
            try {
              await api.deleteGoogleOAuthConfig();
              await load();
            } catch (err: any) {
              setError(err?.message || String(err));
            } finally {
              setBusy(false);
            }
          },
        },
      ],
    );
  };

  const configured = !!status?.configured;
  const canSave = !!clientId.trim() && !!clientSecret.trim() && !busy;

  return (
    <View accessibilityLabel="Google OAuth App">
      <Text style={styles.title}>Google OAuth App</Text>
      <Text style={styles.hint}>
        Server-wide Google OAuth client so users can connect Google from Account, Connections.
      </Text>
      {loading ? (
        <ActivityIndicator color={colors.gray400} />
      ) : (
        <>
          {configured && !editing ? (
            <View>
              <Text style={styles.detail}>
                Client ID: <Text style={styles.mono}>{status?.clientId}</Text>
              </Text>
              <View style={styles.row}>
                <TouchableOpacity style={styles.secondaryBtn} onPress={() => setEditing(true)}>
                  <Text style={styles.secondaryBtnText}>Replace</Text>
                </TouchableOpacity>
                <TouchableOpacity style={styles.secondaryBtn} onPress={remove} disabled={busy}>
                  <Text style={styles.dangerText}>Remove</Text>
                </TouchableOpacity>
              </View>
            </View>
          ) : (
            <View>
              <TextInput
                style={styles.input}
                placeholder="Client ID"
                placeholderTextColor={colors.gray500}
                autoCapitalize="none"
                autoCorrect={false}
                value={clientId}
                onChangeText={setClientId}
                accessibilityLabel="Google OAuth client ID"
              />
              <TextInput
                style={styles.input}
                placeholder="Client secret"
                placeholderTextColor={colors.gray500}
                autoCapitalize="none"
                autoCorrect={false}
                secureTextEntry
                value={clientSecret}
                onChangeText={setClientSecret}
                accessibilityLabel="Google OAuth client secret"
              />
              {status?.redirectUri ? (
                <Text style={styles.detail}>
                  Authorized redirect URI: <Text style={styles.mono}>{status.redirectUri}</Text>
                </Text>
              ) : null}
              <View style={styles.row}>
                <TouchableOpacity
                  style={[styles.primaryBtn, !canSave && styles.disabled]}
                  onPress={save}
                  disabled={!canSave}
                >
                  <Text style={styles.primaryBtnText}>Save</Text>
                </TouchableOpacity>
                {configured ? (
                  <TouchableOpacity style={styles.secondaryBtn} onPress={() => setEditing(false)}>
                    <Text style={styles.secondaryBtnText}>Cancel</Text>
                  </TouchableOpacity>
                ) : null}
              </View>
            </View>
          )}
          {error ? <Text style={styles.error}>{error}</Text> : null}
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  title: { fontSize: 15, fontWeight: '600', color: colors.white, marginBottom: 4 },
  hint: { fontSize: 12, color: colors.gray500, marginBottom: 10 },
  detail: { fontSize: 12, color: colors.gray400, marginBottom: 8 },
  mono: { fontFamily: 'Courier', color: colors.white },
  row: { flexDirection: 'row', gap: 8, marginTop: 4 },
  input: {
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    color: colors.white,
    marginBottom: 8,
  },
  primaryBtn: {
    backgroundColor: colors.blue600,
    borderRadius: 8,
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  primaryBtnText: { color: colors.white, fontWeight: '600' },
  secondaryBtn: {
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 8,
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  secondaryBtnText: { color: colors.gray300 },
  dangerText: { color: colors.red400 },
  disabled: { opacity: 0.5 },
  error: { fontSize: 12, color: colors.red400, marginTop: 8 },
});

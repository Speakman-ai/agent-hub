import React, { useState } from 'react';
import { Alert, StyleSheet, Switch, Text, TextInput, TouchableOpacity, View } from 'react-native';
import {
  QA_MAIN_ACCOUNT_HINT,
  QA_MAIN_ACCOUNT_LABEL,
  draftFromQaEnvironment,
  emptyQaAccount,
  mainQaAccount,
  qaEnvironmentDraftToInput,
  validateQaEnvironmentDraft,
  type QaAccountDraft,
  type QaEnvironmentDraft,
  type QaEnvironmentWire,
} from '@shared/utils/qaEnvironments';
import { api } from '../utils/api';
import { colors } from '../theme/colors';

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** The logins for the app Finalize QA starts: one entry per project. */
export default function FinalizeQaAccountsEditor({
  projectId,
  initial,
  onSaved,
  onDeleted,
}: {
  projectId: string;
  initial: QaEnvironmentDraft;
  onSaved: (env: QaEnvironmentWire) => void;
  onDeleted: () => void;
}) {
  const [draft, setDraft] = useState(initial);
  const [dirty, setDirty] = useState(!initial.id);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Edits are locked while a save is in flight: the response replaces the
  // draft, so anything typed meanwhile would be silently dropped.
  const update = (patch: Partial<QaEnvironmentDraft>) => {
    if (saving) return;
    setDraft((d) => ({ ...d, ...patch }));
    setDirty(true);
  };
  const updateAccount = (key: string, patch: Partial<QaAccountDraft>) =>
    update({ accounts: draft.accounts.map((a) => (a.key === key ? { ...a, ...patch } : a)) });

  const save = async () => {
    const invalid = validateQaEnvironmentDraft(draft);
    if (invalid) return setError(invalid);
    setSaving(true);
    setError(null);
    try {
      const input = qaEnvironmentDraftToInput(draft);
      const res = draft.id
        ? await api.updateQaEnvironment(projectId, draft.id, input)
        : await api.createQaEnvironment(projectId, input);
      setDraft(draftFromQaEnvironment(res.environment));
      setDirty(false);
      onSaved(res.environment);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setSaving(false);
    }
  };

  const remove = () => {
    if (!draft.id) return onDeleted();
    const id = draft.id;
    Alert.alert('Delete test accounts', `Delete "${draft.name}" and its test accounts?`, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Delete',
        style: 'destructive',
        onPress: () => {
          api
            .deleteQaEnvironment(projectId, id)
            .then(onDeleted)
            .catch((e) => setError(errorText(e)));
        },
      },
    ]);
  };

  return (
    <View style={styles.card} testID="qa-env-editor">
      <Text style={styles.label}>Name</Text>
      <TextInput
        editable={!saving}
        style={styles.input}
        placeholder="Staging"
        placeholderTextColor={colors.gray500}
        value={draft.name}
        onChangeText={(name) => update({ name })}
      />
      <Text style={styles.hint} testID="qa-env-finalize">
        Used only by Finalize QA, which starts a fresh environment for each run.
      </Text>
      <Text style={styles.label}>Notes about the app</Text>
      <TextInput
        editable={!saving}
        style={[styles.input, styles.multiline]}
        multiline
        placeholder="Build or version, seed data, feature flags, rate limits, anything a tester should know."
        placeholderTextColor={colors.gray500}
        value={draft.notes}
        onChangeText={(notes) => update({ notes })}
      />
      <Text style={styles.label}>Test accounts</Text>
      {draft.accounts.length > 1 ? <Text style={styles.hint}>{QA_MAIN_ACCOUNT_HINT}</Text> : null}
      {draft.accounts.map((a, i) => (
        <View key={a.key} style={styles.account} testID="qa-env-account">
          <View style={styles.accountHeader}>
            <Text style={styles.accountTitle}>Account {i + 1}</Text>
            <TouchableOpacity
              disabled={saving}
              accessibilityLabel={`Remove account ${i + 1}`}
              onPress={() => update({ accounts: draft.accounts.filter((x) => x.key !== a.key) })}
            >
              <Text style={styles.remove}>Remove</Text>
            </TouchableOpacity>
          </View>
          <TextInput
            editable={!saving}
            style={styles.input}
            accessibilityLabel={`Account ${i + 1} label`}
            placeholder="Label (e.g. Admin)"
            placeholderTextColor={colors.gray500}
            value={a.label}
            onChangeText={(label) => updateAccount(a.key, { label })}
          />
          <TextInput
            editable={!saving}
            style={styles.input}
            accessibilityLabel={`Account ${i + 1} username`}
            placeholder="Username or email"
            placeholderTextColor={colors.gray500}
            autoCapitalize="none"
            autoCorrect={false}
            value={a.username}
            onChangeText={(username) => updateAccount(a.key, { username })}
          />
          <TextInput
            editable={!saving}
            style={styles.input}
            accessibilityLabel={`Account ${i + 1} password`}
            placeholder="Password"
            placeholderTextColor={colors.gray500}
            secureTextEntry
            autoCapitalize="none"
            autoCorrect={false}
            textContentType="oneTimeCode"
            value={a.password}
            onChangeText={(password) => updateAccount(a.key, { password })}
          />
          <TextInput
            editable={!saving}
            style={styles.input}
            accessibilityLabel={`Account ${i + 1} notes`}
            placeholder="Notes (role, permissions, 2FA)"
            placeholderTextColor={colors.gray500}
            value={a.notes}
            onChangeText={(notes) => updateAccount(a.key, { notes })}
          />
          {draft.accounts.length > 1 ? (
            <View style={styles.mainRow}>
              <Switch
                accessibilityLabel={`Account ${i + 1} is the main account`}
                disabled={saving}
                value={a === mainQaAccount(draft.accounts)}
                onValueChange={(on) => {
                  // There is always one, so it changes by choosing another.
                  if (!on) return;
                  update({
                    accounts: draft.accounts.map((x) => ({ ...x, main: x.key === a.key })),
                  });
                }}
              />
              <Text style={styles.mainText}>{QA_MAIN_ACCOUNT_LABEL}</Text>
            </View>
          ) : null}
        </View>
      ))}
      <TouchableOpacity
        disabled={saving}
        style={styles.secondary}
        onPress={() => update({ accounts: [...draft.accounts, emptyQaAccount()] })}
      >
        <Text style={styles.secondaryText}>+ Add account</Text>
      </TouchableOpacity>
      {error ? <Text style={styles.error}>{error}</Text> : null}
      <View style={styles.actions}>
        <TouchableOpacity
          testID="qa-env-save"
          disabled={saving || !dirty}
          onPress={() => void save()}
          style={[styles.primary, (saving || !dirty) && styles.disabled]}
        >
          <Text style={styles.primaryText}>
            {saving ? 'Saving…' : draft.id ? 'Save' : 'Create'}
          </Text>
        </TouchableOpacity>
        <TouchableOpacity disabled={saving} onPress={remove}>
          <Text style={styles.remove}>{draft.id ? 'Delete' : 'Discard'}</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  hint: { fontSize: 12, color: colors.gray500 },
  card: {
    borderWidth: 1,
    borderColor: colors.gray800,
    borderRadius: 8,
    padding: 12,
    gap: 6,
    backgroundColor: colors.gray900,
  },
  label: { fontSize: 12, color: colors.gray400, marginTop: 6 },
  input: {
    borderWidth: 1,
    borderColor: colors.gray700,
    backgroundColor: colors.gray950,
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 14,
    color: colors.gray100,
  },
  multiline: { minHeight: 72, textAlignVertical: 'top' },
  account: { borderWidth: 1, borderColor: colors.gray800, borderRadius: 6, padding: 8, gap: 6 },
  accountHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  accountTitle: { fontSize: 12, color: colors.gray300 },
  remove: { fontSize: 13, color: colors.red400 },
  secondary: {
    alignSelf: 'flex-start',
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  secondaryText: { fontSize: 13, color: colors.gray300 },
  actions: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: 8,
  },
  primary: {
    alignSelf: 'flex-start',
    backgroundColor: colors.blue600,
    borderRadius: 6,
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  primaryText: { fontSize: 13, color: colors.white },
  disabled: { opacity: 0.5 },
  mainRow: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 6 },
  mainText: { fontSize: 13, color: colors.gray300 },
  error: { fontSize: 13, color: colors.red400 },
});

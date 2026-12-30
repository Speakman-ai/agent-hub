import React from 'react';
import { Alert, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import {
  PRODUCTION_DATABASE_REFRESH_MS,
  productionDatabaseSourceFrom,
  useProductionDatabase,
} from '@shared/hooks/useProductionDatabase';
import {
  PRODUCTION_DATABASE_COPY as COPY,
  databaseCopyText,
  databaseRestoreText,
} from '@shared/utils/productionDatabase';
import { useVisibleIntervalRefresh } from '../../hooks/useVisibleIntervalRefresh';
import { api } from '../../utils/api';
import { colors } from '../../theme/colors';

const source = productionDatabaseSourceFrom(api);

const confirm = (question: string): Promise<boolean> =>
  new Promise((resolve) =>
    Alert.alert(
      COPY.title,
      question,
      [
        { text: 'Cancel', style: 'cancel', onPress: () => resolve(false) },
        { text: 'Continue', onPress: () => resolve(true) },
      ],
      { cancelable: true, onDismiss: () => resolve(false) },
    ),
  );

function Button({
  label,
  testID,
  disabled = false,
  color = colors.gray700,
  onPress,
}: {
  label: string;
  testID: string;
  disabled?: boolean;
  color?: string;
  onPress: () => void;
}) {
  return (
    <TouchableOpacity
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={[styles.button, { backgroundColor: color }, disabled && styles.off]}
    >
      <Text style={styles.buttonText}>{label}</Text>
    </TouchableOpacity>
  );
}

/**
 * The database of the production app of a project created with the self-running
 * option, with the same fields as on the web. Renders nothing for any other project.
 */
export default function ProductionDatabaseSection({
  project,
}: {
  project: { id: string; autonomy?: unknown };
}) {
  const s = useProductionDatabase(source, project, confirm);
  useVisibleIntervalRefresh(s.reload, PRODUCTION_DATABASE_REFRESH_MS, {
    enabled: !!project.autonomy,
  });
  if (!project.autonomy) return null;
  const { data } = s;
  const ready = data?.state === 'ready';
  return (
    <View style={styles.section} testID="production-database">
      <Text style={styles.heading}>{COPY.title}</Text>
      <Text style={styles.hint}>{COPY.hint}</Text>
      {!data && !s.failed ? <Text style={styles.hint}>Loading…</Text> : null}
      {!data && s.failed ? (
        <>
          <Text style={styles.problem}>{COPY.loadFailed}</Text>
          <Button label="Try again" testID="database-retry" onPress={() => void s.reload()} />
        </>
      ) : null}
      {ready && !data.canManage ? (
        <Text style={styles.warn} testID="database-read-only">
          {COPY.readOnly}
        </Text>
      ) : null}
      {s.problem ? (
        <Text style={styles.problem} testID="database-problem">
          {s.problem}
        </Text>
      ) : null}
      {s.fields.map((f) => (
        <View key={f.key} style={styles.item} testID={`database-${f.key}`}>
          <Text style={styles.label}>{f.label}</Text>
          <Text style={[styles.value, f.bad && styles.bad]}>{f.text}</Text>
          {f.key === 'password' ? (
            <Button
              label={COPY.changePassword}
              testID="database-change-password"
              disabled={!s.canChangePassword}
              onPress={() => void s.changePassword()}
            />
          ) : null}
        </View>
      ))}
      {ready ? (
        <View style={styles.item}>
          <Text style={styles.title}>{COPY.restoreTitle}</Text>
          <Text style={styles.hint}>{COPY.restoreHint}</Text>
          <Text style={styles.label}>{COPY.restoreLabel}</Text>
          <TextInput
            testID="database-restore-time"
            accessibilityLabel={COPY.restoreLabel}
            style={[styles.input, s.locked && styles.off]}
            value={s.time}
            editable={!s.locked}
            autoCapitalize="none"
            autoCorrect={false}
            onChangeText={s.setTime}
          />
          <Button
            label={COPY.restoreButton}
            testID="database-restore"
            color={colors.blue600}
            disabled={!s.canRestore}
            onPress={() => void s.restore()}
          />
          {data.restores.map((r) => (
            <Text
              key={r.id}
              style={r.state === 'failed' ? styles.problem : styles.hint}
              testID={`database-restore-${r.id}`}
            >
              {databaseRestoreText(r)}
            </Text>
          ))}
        </View>
      ) : null}
      {data && data.databases.length > 1 ? (
        <View style={styles.item}>
          <Text style={styles.title}>{COPY.databasesTitle}</Text>
          {data.databases.map((d) => (
            <View key={d.id} testID={`database-copy-${d.id}`} style={styles.copy}>
              <Text style={styles.value}>{databaseCopyText(d)}</Text>
              {d.active ? null : (
                <View style={styles.actions}>
                  <Button
                    label={COPY.use}
                    testID={`database-use-${d.id}`}
                    disabled={s.locked}
                    onPress={() => void s.use(d.id)}
                  />
                  <Button
                    label={COPY.remove}
                    testID={`database-delete-${d.id}`}
                    color={colors.red600}
                    disabled={s.locked}
                    onPress={() => void s.remove(d.id)}
                  />
                </View>
              )}
            </View>
          ))}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  section: {
    marginTop: 16,
    padding: 12,
    gap: 10,
    borderWidth: 1,
    borderColor: colors.gray800,
    borderRadius: 8,
  },
  heading: { fontSize: 16, fontWeight: '600', color: colors.white },
  title: { fontSize: 14, fontWeight: '600', color: colors.gray200 },
  item: { gap: 6, paddingTop: 10, borderTopWidth: 1, borderTopColor: colors.gray800 },
  copy: { gap: 6 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  label: { fontSize: 12, color: colors.gray400 },
  value: { fontSize: 13, color: colors.gray200 },
  bad: { color: colors.red400 },
  hint: { fontSize: 12, color: colors.gray500 },
  warn: { fontSize: 12, color: colors.amber400 },
  problem: { fontSize: 12, color: colors.red400 },
  input: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 8,
    color: colors.gray200,
  },
  button: { alignSelf: 'flex-start', paddingHorizontal: 12, paddingVertical: 8, borderRadius: 8 },
  off: { opacity: 0.5 },
  buttonText: { fontSize: 13, color: colors.white },
});

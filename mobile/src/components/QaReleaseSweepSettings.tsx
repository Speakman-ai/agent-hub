import React, { useEffect, useRef, useState } from 'react';
import { StyleSheet, Switch, Text, TextInput, TouchableOpacity, View } from 'react-native';
import {
  formatTokens,
  parseReleaseSweepSettingsForm,
  releaseSweepTargetRows,
  type QaReleaseSweepSettingsWire,
  type QaReleaseSweepTargetWire,
} from '@shared/utils/qaReleaseSweep';
import { api } from '../utils/api';
import { colors } from '../theme/colors';

interface Form {
  autoFix: boolean;
  featureCap: string;
  tokenBudget: string;
  targets: QaReleaseSweepTargetWire[];
}

function toForm(settings: QaReleaseSweepSettingsWire): Form {
  return {
    autoFix: settings.autoFix,
    featureCap: String(settings.featureCap),
    tokenBudget: formatTokens(settings.tokenBudget),
    targets: releaseSweepTargetRows(settings),
  };
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Release sweep settings on mobile: per deploy environment opt-in and target
 * URL, the per-run feature cap and token budget, and auto-fix (off by default).
 */
export default function QaReleaseSweepSettings({ projectId }: { projectId: string }) {
  // The form is tagged with the project it was loaded for. Until that
  // project's settings load, there is no form, so nothing can be saved to a
  // project from another project's values.
  const [loaded, setLoaded] = useState<{ projectId: string; form: Form } | null>(null);
  const form = loaded?.projectId === projectId ? loaded.form : null;
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [newEnv, setNewEnv] = useState('');
  const currentProject = useRef(projectId);
  currentProject.current = projectId;

  useEffect(() => {
    let cancelled = false;
    setLoaded(null);
    setSaving(false);
    setError(null);
    setNotice(null);
    setNewEnv('');
    api
      .getQaReleaseSweepSettings(projectId)
      .then(({ settings }) => !cancelled && setLoaded({ projectId, form: toForm(settings) }))
      .catch((e) => !cancelled && setError(errorText(e)));
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  const setForm = (update: Form | ((f: Form) => Form)) =>
    setLoaded((cur) =>
      cur && cur.projectId === projectId
        ? { projectId, form: typeof update === 'function' ? update(cur.form) : update }
        : cur,
    );

  const setTarget = (i: number, patch: Partial<QaReleaseSweepTargetWire>) =>
    setForm((f) => ({
      ...f,
      targets: f.targets.map((t, j) => (j === i ? { ...t, ...patch } : t)),
    }));

  const save = async () => {
    if (!form || saving) return;
    const parsed = parseReleaseSweepSettingsForm(form);
    if (!parsed.ok) {
      setError(parsed.error);
      return;
    }
    const target = projectId;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const { settings } = await api.updateQaReleaseSweepSettings(target, parsed.input);
      if (currentProject.current !== target) return;
      setLoaded({ projectId: target, form: toForm(settings) });
      setNotice('Saved.');
    } catch (e) {
      if (currentProject.current === target) setError(errorText(e));
    } finally {
      if (currentProject.current === target) setSaving(false);
    }
  };

  const runNow = async (environment: string) => {
    const target = projectId;
    setError(null);
    setNotice(null);
    try {
      const { sweep } = await api.startQaReleaseSweep(target, environment);
      if (currentProject.current !== target) return;
      setNotice(
        sweep.error
          ? `The sweep of ${environment} could not run: ${sweep.error}`
          : `Started a sweep of ${environment}. Results appear on the QA screen.`,
      );
    } catch (e) {
      if (currentProject.current === target) setError(errorText(e));
    }
  };

  const addEnv = () => {
    const name = newEnv.trim();
    if (!name || !form || form.targets.some((t) => t.environment === name)) return;
    setForm((f) => ({
      ...f,
      targets: [...f.targets, { environment: name, enabled: false, targetUrl: '' }],
    }));
    setNewEnv('');
  };

  return (
    <View style={styles.card} testID="qa-release-sweep-settings">
      <Text style={styles.title}>Release sweep</Text>
      <Text style={styles.hint}>
        After each successful deploy to a turned-on environment, the QA agent walks every feature in
        the feature map on the deployed app, checks its proof, saves a screenshot per feature, and
        files a QA finding card for each failure. No plan approval is needed.
      </Text>
      {!form ? (
        <Text style={styles.hint}>Loading…</Text>
      ) : (
        <>
          {form.targets.map((t, i) => (
            <View
              key={t.environment}
              style={styles.target}
              testID={`qa-sweep-target-${t.environment}`}
            >
              <View style={styles.switchRow}>
                <Switch
                  accessibilityLabel={`Sweep after deploys to ${t.environment}`}
                  value={t.enabled}
                  onValueChange={(v) => setTarget(i, { enabled: v })}
                />
                <Text style={styles.envName}>{t.environment}</Text>
                <TouchableOpacity
                  disabled={!t.enabled || !t.targetUrl.trim()}
                  onPress={() => void runNow(t.environment)}
                  style={[styles.secondary, (!t.enabled || !t.targetUrl.trim()) && styles.disabled]}
                >
                  <Text style={styles.secondaryText}>Run now</Text>
                </TouchableOpacity>
              </View>
              <TextInput
                accessibilityLabel={`Target URL for ${t.environment}`}
                placeholder="https://staging.example.com"
                placeholderTextColor={colors.gray600}
                autoCapitalize="none"
                keyboardType="url"
                style={styles.input}
                value={t.targetUrl}
                onChangeText={(v) => setTarget(i, { targetUrl: v })}
              />
            </View>
          ))}
          <View style={styles.switchRow}>
            <TextInput
              accessibilityLabel="New environment name"
              placeholder="Environment name"
              placeholderTextColor={colors.gray600}
              autoCapitalize="none"
              style={[styles.input, styles.flex]}
              value={newEnv}
              onChangeText={setNewEnv}
            />
            <TouchableOpacity onPress={addEnv} style={styles.secondary}>
              <Text style={styles.secondaryText}>Add</Text>
            </TouchableOpacity>
          </View>
          <Text style={styles.label}>Feature cap per run</Text>
          <TextInput
            accessibilityLabel="Feature cap per run"
            keyboardType="number-pad"
            style={styles.input}
            value={form.featureCap}
            onChangeText={(v) => setForm({ ...form, featureCap: v })}
          />
          <Text style={styles.label}>Token budget per run</Text>
          <TextInput
            accessibilityLabel="Token budget per run"
            keyboardType="number-pad"
            style={styles.input}
            value={form.tokenBudget}
            onChangeText={(v) => setForm({ ...form, tokenBudget: v })}
          />
          <View style={styles.switchRow}>
            <Switch
              testID="qa-sweep-autofix"
              accessibilityLabel="Auto-fix sweep findings"
              value={form.autoFix}
              onValueChange={(v) => setForm({ ...form, autoFix: v })}
            />
            <Text style={styles.envName}>Auto-fix findings</Text>
          </View>
          <Text style={styles.hint}>
            Off by default. When on, each new finding card is assigned to the dev agent, which opens
            a fix session. Fixes ship through Finalize; the sweep never merges anything.
          </Text>
          {notice ? <Text style={styles.hint}>{notice}</Text> : null}
          <TouchableOpacity
            testID="qa-release-sweep-save"
            disabled={saving}
            onPress={() => void save()}
            style={[styles.primary, saving && styles.disabled]}
          >
            <Text style={styles.primaryText}>{saving ? 'Saving…' : 'Save'}</Text>
          </TouchableOpacity>
        </>
      )}
      {error ? <Text style={styles.error}>{error}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    borderWidth: 1,
    borderColor: colors.gray800,
    borderRadius: 8,
    padding: 12,
    gap: 6,
    backgroundColor: colors.gray900,
  },
  title: { fontSize: 14, color: colors.gray100 },
  hint: { fontSize: 12, color: colors.gray500 },
  label: { fontSize: 12, color: colors.gray400, marginTop: 6 },
  target: { gap: 4, marginTop: 6 },
  switchRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  envName: { flex: 1, fontSize: 13, color: colors.gray200 },
  flex: { flex: 1 },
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
  secondary: {
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  secondaryText: { fontSize: 13, color: colors.gray300 },
  primary: {
    alignSelf: 'flex-start',
    backgroundColor: colors.blue600,
    borderRadius: 6,
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  primaryText: { fontSize: 13, color: colors.white },
  disabled: { opacity: 0.5 },
  error: { fontSize: 13, color: colors.red400 },
});

import React, { useEffect, useState } from 'react';
import { StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import {
  finalizeQaMode,
  type FinalizeQaMode,
  type FinalizeQaPatch,
  type FinalizeQaSettings,
} from '@shared/utils/finalizeQa';
import {
  FINALIZE_QA_ACCOUNTS_HINT,
  FINALIZE_QA_INTRO,
  FINALIZE_QA_LIMIT_FIELDS,
  FINALIZE_QA_MERGE_QUEUE_NOTE,
  FINALIZE_QA_MODE_OPTIONS,
  FINALIZE_QA_VS_RUN_QA,
  finalizeQaLimitsDirty,
  finalizeQaLimitsForm,
  finalizeQaLimitsPatch,
  type FinalizeQaSetupPage,
} from '@shared/utils/finalizeQaSettings';
import {
  draftFromQaEnvironment,
  emptyFinalizeQaEnvironment,
  type QaEnvironmentWire,
} from '@shared/utils/qaEnvironments';
import { useQaSetup } from '@shared/hooks/useQaSetup';
import { qaSetupView } from '@shared/utils/qaNextStep';
import { finalizeQaRefusal } from '@shared/utils/qaReadiness';
import { useApp } from '../../context/AppContext';
import { api } from '../../utils/api';
import { colors } from '../../theme/colors';
import { QaEnvironmentEditor } from '../QaEnvironmentsSettings';
import FinalizeQaReadiness from './FinalizeQaReadiness';

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** The logins for the app Finalize starts, edited with the QA settings editor. */
function FinalizeQaAccounts({ projectId }: { projectId: string }) {
  const [saved, setSaved] = useState<QaEnvironmentWire | null | undefined>(undefined);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .listQaEnvironments(projectId)
      .then(({ environments }) => {
        if (!cancelled) setSaved(environments.find((e) => e.purpose === 'finalize') ?? null);
      })
      .catch((e) => !cancelled && setError(errorText(e)));
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  const action = open ? 'Close' : saved ? 'Edit test accounts' : 'Add test accounts';
  return (
    <View testID="finalize-qa-accounts">
      <Text style={styles.label}>
        {`Test accounts (optional)${saved ? `: ${saved.accounts.length} saved` : ''}`}
      </Text>
      <Text style={styles.hint}>{FINALIZE_QA_ACCOUNTS_HINT}</Text>
      {error ? (
        <Text style={styles.error} accessibilityRole="alert">
          {error}
        </Text>
      ) : null}
      {saved !== undefined ? (
        <TouchableOpacity
          accessibilityRole="button"
          accessibilityLabel={action}
          onPress={() => setOpen(!open)}
          style={styles.linkRow}
        >
          <Text style={styles.link}>{action}</Text>
        </TouchableOpacity>
      ) : null}
      {open ? (
        <QaEnvironmentEditor
          projectId={projectId}
          initial={saved ? draftFromQaEnvironment(saved) : emptyFinalizeQaEnvironment()}
          finalize
          onSaved={setSaved}
          onDeleted={() => {
            setSaved(null);
            setOpen(false);
          }}
        />
      ) : null}
    </View>
  );
}

/**
 * Mobile mirror of the web `FinalizeQaSection`. `onSave` receives the
 * `finalizeQa` PATCH body and throws on a server error, which renders inline.
 */
export default function FinalizeQaSection({
  projectId,
  settings,
  onSave,
  onOpenPage,
  onOpenSession,
  onSetupChange,
  refreshKey,
}: {
  projectId: string;
  settings: FinalizeQaSettings | null | undefined;
  onSave: (patch: FinalizeQaPatch) => Promise<unknown>;
  onOpenPage: (page: FinalizeQaSetupPage) => void;
  onOpenSession: (session: { sessionId: string; agentId?: string }) => void;
  /** What guided setup recorded changed, possibly because QA was just turned on. */
  onSetupChange?: () => void;
  /** Change it to read the setup again, e.g. on return from a page that fixes a gap. */
  refreshKey?: number;
}) {
  const mode = finalizeQaMode(settings);
  const stored = finalizeQaLimitsForm(settings);
  const storedKey = JSON.stringify(stored);
  const [form, setForm] = useState(stored);
  const [saving, setSaving] = useState(false);
  /** The mode the server would not turn on. */
  const [refused, setRefused] = useState<FinalizeQaMode | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => setForm(JSON.parse(storedKey)), [storedKey]);
  useEffect(() => setRefused(null), [projectId, mode]);

  const dirty = finalizeQaLimitsDirty(form, settings);

  const save = async (patch: FinalizeQaPatch) => {
    setSaving(true);
    setError(null);
    try {
      await onSave(patch);
      if (patch.mode) setRefused(null);
    } catch (e) {
      if (finalizeQaRefusal(e) && patch.mode) setRefused(patch.mode);
      else setError(errorText(e));
    } finally {
      setSaving(false);
    }
  };

  const { subscribeQaUpdates } = useApp();
  const qa = useQaSetup({
    api,
    projectId,
    subscribe: subscribeQaUpdates,
    refreshKey: `${refreshKey}:${mode}:${settings?.productionLikeData}`,
    handlers: {
      onTurnOn: ({ mode: wanted, override }) =>
        void save({ mode: wanted, ...(override ? { overrideReadiness: true } : {}) }),
      onOpenPage,
      onOpenSession,
      onSetupChange,
    },
  });
  const view =
    qa.data && qaSetupView({ settings, ...qa.data, mayStart: qa.data.link.mayStart, refused });

  const saveLimits = () => {
    const { patch, error: invalid } = finalizeQaLimitsPatch(form, settings);
    if (invalid) return setError(invalid);
    void save(patch);
  };

  return (
    <View style={styles.section} testID="finalize-qa-section">
      <Text style={styles.title}>QA before push</Text>
      <Text style={styles.hint}>{FINALIZE_QA_INTRO}</Text>
      <Text style={styles.hint}>{FINALIZE_QA_VS_RUN_QA}</Text>

      <View style={styles.options}>
        {FINALIZE_QA_MODE_OPTIONS.map((option) => {
          const on = option.value === mode;
          return (
            <TouchableOpacity
              key={option.value}
              disabled={saving}
              onPress={() => {
                if (!on) void save({ mode: option.value });
              }}
              accessibilityRole="radio"
              accessibilityLabel={option.label}
              accessibilityState={{ selected: on }}
              style={[styles.option, on && styles.optionOn]}
            >
              <Text style={[styles.optionText, on && styles.optionTextOn]}>
                {option.label}
                {option.suggested ? ' (suggested start)' : ''}
              </Text>
              <Text style={styles.optionHint}>{option.hint}</Text>
            </TouchableOpacity>
          );
        })}
      </View>

      {mode === 'required' ? (
        <Text style={styles.warning}>{FINALIZE_QA_MERGE_QUEUE_NOTE}</Text>
      ) : null}

      {error ? (
        <Text style={styles.error} accessibilityRole="alert">
          {error}
        </Text>
      ) : null}

      {view ? (
        <FinalizeQaReadiness
          view={view}
          qa={qa}
          saving={saving}
          productionLikeData={settings?.productionLikeData === true}
          onProductionLikeData={(on) => void save({ productionLikeData: on })}
        />
      ) : qa.loadError ? null : (
        <Text style={styles.hint}>Reading the QA setup…</Text>
      )}
      {qa.loadError ? (
        <>
          <Text style={styles.error} accessibilityRole="alert">
            {`The QA setup could not be read. ${qa.loadError}`}
          </Text>
          <TouchableOpacity
            accessibilityRole="button"
            accessibilityLabel="Try again"
            onPress={qa.reload}
            style={styles.linkRow}
          >
            <Text style={styles.link}>Try again</Text>
          </TouchableOpacity>
        </>
      ) : null}

      {mode !== 'off' ? (
        <>
          {FINALIZE_QA_LIMIT_FIELDS.map(({ key, label, hint, range }) => (
            <View key={key}>
              <Text style={styles.label}>{label}</Text>
              <TextInput
                value={form[key]}
                editable={!saving}
                onChangeText={(text) => setForm((f) => ({ ...f, [key]: text }))}
                keyboardType="number-pad"
                accessibilityLabel={label}
                style={styles.input}
              />
              <Text style={styles.hint}>{`${hint} ${range}.`}</Text>
            </View>
          ))}
          <TouchableOpacity
            disabled={saving || !dirty}
            onPress={saveLimits}
            accessibilityRole="button"
            accessibilityLabel="Save limits"
            style={[styles.saveBtn, (saving || !dirty) && styles.disabled]}
          >
            <Text style={styles.saveText}>Save limits</Text>
          </TouchableOpacity>
        </>
      ) : null}
      {mode !== 'off' || view?.showAccounts ? <FinalizeQaAccounts projectId={projectId} /> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  section: { marginTop: 24, paddingTop: 16, borderTopWidth: 1, borderTopColor: colors.gray800 },
  title: { fontSize: 16, fontWeight: '600', color: colors.white },
  hint: { fontSize: 12, color: colors.gray500, marginTop: 4 },
  warning: { fontSize: 12, color: colors.amber400, marginTop: 8 },
  label: { fontSize: 13, color: colors.gray300, marginTop: 14, marginBottom: 6 },
  options: { marginTop: 10, gap: 6 },
  option: {
    paddingVertical: 8,
    paddingHorizontal: 10,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: colors.gray700,
    backgroundColor: colors.gray900,
  },
  optionOn: { borderColor: colors.emerald600, backgroundColor: colors.emerald900_40 },
  optionText: { fontSize: 13, color: colors.gray200 },
  optionTextOn: { color: colors.emerald300 },
  optionHint: { fontSize: 12, color: colors.gray400, marginTop: 2 },
  input: {
    alignSelf: 'flex-start',
    minWidth: 90,
    backgroundColor: colors.gray900,
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 8,
    padding: 8,
    color: colors.gray200,
    fontSize: 13,
  },
  saveBtn: {
    alignSelf: 'flex-start',
    marginTop: 12,
    paddingVertical: 6,
    paddingHorizontal: 14,
    borderRadius: 8,
    backgroundColor: colors.emerald700,
  },
  disabled: { opacity: 0.4 },
  saveText: { fontSize: 13, color: colors.white, fontWeight: '600' },
  linkRow: { alignSelf: 'flex-start', paddingVertical: 8 },
  link: { fontSize: 13, color: colors.blue400 },
  error: { fontSize: 12, color: colors.red400, marginTop: 8 },
});

import React, { type ReactNode } from 'react';
import {
  ActivityIndicator,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import {
  useSignalLimitDraft,
  useSignalSettings,
  type SignalSettingsForm,
} from '@shared/hooks/useSignalSettings';
import {
  FINALIZE_AUTOMATION_LEVELS,
  type FinalizeAutomationLevel,
} from '@shared/utils/sessionLabels';
import {
  SIGNAL_SETTINGS_COPY as COPY,
  SIGNAL_SOURCE_COPY,
  ownerGoneWarning,
  sessionsBlockedReason,
  shipConfirmation,
  type SignalLimitKey,
  type SignalSettingField,
} from '@shared/utils/signalSettingsForm';
import {
  SIGNAL_BUILD_LEVEL_LABELS,
  SIGNAL_SETTING_KEYS,
  SIGNAL_SOURCES,
  type SignalSettings,
  type SignalSource,
} from '@shared/utils/signals';
import OptionPicker from '../components/OptionPicker';
import ProjectScreenHeader from '../components/ProjectScreenHeader';
import { useApp } from '../context/AppContext';
import { useSignalEvents } from '../hooks/useSignalEvents';
import { colors } from '../theme/colors';
import { api } from '../utils/api';

interface ProjectWithSignals {
  id: string;
  signals?: SignalSettings | null;
}

/** Where each source itself is set up. */
const SOURCE_SCREENS: Record<SignalSource, { screen: string; params?: object }> = {
  log_issue: { screen: 'Logs', params: { initialTab: 'sources' } },
  bug_report: { screen: 'CustomerSupport' },
  infra_alert: { screen: 'Infrastructure', params: { initialTab: 'alerts' } },
};

const LEVEL_OPTIONS = FINALIZE_AUTOMATION_LEVELS.map((value) => ({
  value,
  label: SIGNAL_BUILD_LEVEL_LABELS[value],
}));

/** Which production signals become cards and sessions, and who owns those sessions. */
export default function SignalsSettingsScreen({ route, navigation }: any) {
  const { projectId, project: routeProject } = route.params || {};
  const { projects } = useApp();
  const project = projects?.find((p: { id: string }) => p.id === projectId) || routeProject;
  return (
    <SafeAreaView style={styles.screen} edges={['top']}>
      <ProjectScreenHeader
        title={COPY.title}
        project={project}
        onBack={() => navigation.goBack()}
      />
      {project ? (
        <SettingsForm
          key={project.id}
          project={project}
          // A new screen each time: one already open would keep the tab it is on.
          open={(screen, params) => navigation.push(screen, { projectId, project, ...params })}
        />
      ) : (
        <Text style={styles.missing}>Project not found.</Text>
      )}
    </SafeAreaView>
  );
}

function SettingsForm({
  project,
  open,
}: {
  project: ProjectWithSignals;
  open: (screen: string, params?: object) => void;
}) {
  const { applyProjectUpdate } = useApp();
  const form = useSignalSettings(project, {
    api,
    subscribe: useSignalEvents(),
    onSaved: (saved) => applyProjectUpdate(project.id, saved, ['signals']),
  });
  const { settings, epics, loadError, saving } = form;
  return (
    <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
      <Text style={styles.note}>{COPY.hint}</Text>
      <View style={styles.row}>
        <TouchableOpacity onPress={() => open('Signals')} testID="signals-open-list">
          <Text style={styles.link}>{COPY.openList}</Text>
        </TouchableOpacity>
        {saving ? <ActivityIndicator size="small" color={colors.gray400} /> : null}
      </View>
      {loadError ? (
        <TouchableOpacity onPress={() => void form.reload()} testID="signals-reload">
          <Text style={styles.error}>{loadError} Tap to try again.</Text>
        </TouchableOpacity>
      ) : null}
      <OwnerSetting form={form} />
      {SIGNAL_SOURCES.map((source) => (
        <SourceBlock
          key={source}
          source={source}
          form={form}
          onConfigure={() => open(SOURCE_SCREENS[source].screen, SOURCE_SCREENS[source].params)}
        />
      ))}
      <View style={styles.panel}>
        <LimitSetting limit="cardsPerDay" form={form} />
        <LimitSetting limit="maxSessions" form={form} />
        <Setting form={form} field="epicId" label={COPY.epic.label} note={COPY.epic.help}>
          <OptionPicker
            testID="signals-epic"
            label={COPY.epic.label}
            value={settings.epicId ?? ''}
            options={[
              { value: '', label: COPY.epic.none },
              ...epics.map((epic) => ({ value: epic.id, label: epic.name })),
            ]}
            onChange={(id) => form.setEpic(id || null)}
          />
        </Setting>
      </View>
    </ScrollView>
  );
}

/** One control with its label, a line about it, and what the Hub said when it refused a change. */
function Setting({
  form,
  field,
  label,
  note,
  problem,
  inline = false,
  children,
}: {
  form: SignalSettingsForm;
  field: SignalSettingField;
  label: string;
  note?: string | null;
  problem?: string | null;
  /** The control sits beside its label instead of below it. */
  inline?: boolean;
  children: ReactNode;
}) {
  const message = problem ?? (form.error?.field === field ? form.error.message : null);
  return (
    <View style={styles.setting} testID={`signals-setting-${field}`}>
      <View style={inline ? styles.row : styles.setting}>
        <Text style={styles.label}>{label}</Text>
        {children}
      </View>
      {note ? <Text style={styles.note}>{note}</Text> : null}
      {message ? (
        <Text style={styles.error} accessibilityRole="alert" testID={`signals-error-${field}`}>
          {message}
        </Text>
      ) : null}
    </View>
  );
}

function OwnerSetting({ form }: { form: SignalSettingsForm }) {
  const { owners } = form;
  const current = owners?.current ?? null;
  const warning = owners && ownerGoneWarning(owners);
  const name = current ? (current.name ?? 'Unknown user') : COPY.owner.none;
  const readOnly = owners && !owners.canChange;
  const gone = current && !owners?.owners.some((o) => o.userId === current.userId);
  return (
    <View style={styles.panel}>
      <Setting
        form={form}
        field="owner"
        label={COPY.owner.label}
        note={readOnly ? `${COPY.owner.help} ${COPY.owner.readOnly}` : COPY.owner.help}
      >
        {!owners ? (
          <Text style={styles.note}>{form.loadError ? 'Not loaded' : 'Loading…'}</Text>
        ) : readOnly ? (
          <Text style={styles.value} testID="signals-owner-name">
            {name}
          </Text>
        ) : (
          <OptionPicker
            testID="signals-owner"
            label={COPY.owner.label}
            value={current?.userId ?? ''}
            options={[
              { value: '', label: COPY.owner.none },
              ...(gone ? [{ value: current.userId, label: `${name} (no access)` }] : []),
              ...owners.owners.map((o) => ({ value: o.userId, label: o.name })),
            ]}
            onChange={(id) => form.setOwner(id || null)}
          />
        )}
      </Setting>
      {warning ? (
        <Text style={styles.warning} testID="signals-owner-gone">
          {warning}
        </Text>
      ) : null}
    </View>
  );
}

function SourceBlock({
  source,
  form,
  onConfigure,
}: {
  source: SignalSource;
  form: SignalSettingsForm;
  onConfigure: () => void;
}) {
  const { settings, owners, pending } = form;
  const key = SIGNAL_SETTING_KEYS[source];
  const copy = SIGNAL_SOURCE_COPY[source];
  const value = settings.sources[key];
  const asked = pending?.source === source ? pending : null;
  const blocked = owners && sessionsBlockedReason(value, owners.current);
  const ship = asked && shipConfirmation(source, asked.level);
  return (
    <View style={styles.panel} testID={`signals-source-${source}`}>
      <Text style={styles.title}>{copy.title}</Text>
      <Text style={styles.note}>{copy.help}</Text>
      <TouchableOpacity onPress={onConfigure} testID={`signals-configure-${source}`}>
        <Text style={styles.link}>{copy.configure}</Text>
      </TouchableOpacity>
      <Setting form={form} field={`${key}.fileCards`} label={COPY.fileCards} inline>
        <YesNo
          label={`${copy.title}: ${COPY.fileCards}`}
          testID={`signals-file-cards-${source}`}
          on={value.fileCards}
          onChange={(on) => form.setFileCards(source, on)}
        />
      </Setting>
      <Setting
        form={form}
        field={`${key}.autoCreateSessions`}
        label={COPY.autoCreateSessions}
        note={value.autoCreateSessions ? null : blocked}
        inline
      >
        <YesNo
          label={`${copy.title}: ${COPY.autoCreateSessions}`}
          testID={`signals-sessions-${source}`}
          on={value.autoCreateSessions || asked?.patch.autoCreateSessions === true}
          // Turning them off is always possible, also after the owner left.
          disabled={!value.autoCreateSessions && (!owners || !!blocked)}
          onChange={(on) => form.setSessions(source, on)}
        />
      </Setting>
      <Setting
        form={form}
        field={`${key}.buildLevel`}
        label={COPY.buildLevel}
        note={value.autoCreateSessions ? null : COPY.buildLevelOff}
      >
        <OptionPicker
          testID={`signals-level-${source}`}
          label={`${copy.title}: ${COPY.buildLevel}`}
          value={asked?.level ?? value.buildLevel}
          options={LEVEL_OPTIONS}
          disabled={!value.autoCreateSessions}
          onChange={(level) => form.setBuildLevel(source, level as FinalizeAutomationLevel)}
        />
      </Setting>
      {ship ? (
        <View style={styles.confirm} accessibilityRole="alert" testID={`signals-confirm-${source}`}>
          <Text style={styles.confirmTitle}>{ship.title}</Text>
          <Text style={styles.confirmText}>{ship.text}</Text>
          <View style={styles.buttons}>
            <TouchableOpacity
              accessibilityRole="button"
              onPress={form.confirmPending}
              style={[styles.button, styles.confirmButton]}
              testID="signals-confirm-yes"
            >
              <Text style={styles.confirmButtonText}>{ship.confirm}</Text>
            </TouchableOpacity>
            <TouchableOpacity
              accessibilityRole="button"
              onPress={form.cancelPending}
              style={styles.button}
              testID="signals-confirm-cancel"
            >
              <Text style={styles.value}>Cancel</Text>
            </TouchableOpacity>
          </View>
        </View>
      ) : null}
    </View>
  );
}

function YesNo({
  label,
  testID,
  on,
  disabled = false,
  onChange,
}: {
  label: string;
  testID: string;
  on: boolean;
  disabled?: boolean;
  onChange: (on: boolean) => void;
}) {
  return (
    <TouchableOpacity
      testID={testID}
      accessibilityRole="switch"
      accessibilityLabel={label}
      accessibilityState={{ checked: on, disabled }}
      disabled={disabled}
      onPress={() => onChange(!on)}
      style={[styles.yesNo, disabled && styles.disabled]}
    >
      <Text style={styles.note}>{on ? 'Yes' : 'No'}</Text>
      <View style={[styles.track, on && styles.trackOn]}>
        <View style={styles.thumb} />
      </View>
    </TouchableOpacity>
  );
}

function LimitSetting({ limit, form }: { limit: SignalLimitKey; form: SignalSettingsForm }) {
  const { text, setText, commit, problem } = useSignalLimitDraft(limit, form);
  return (
    <Setting
      form={form}
      field={limit}
      label={COPY[limit].label}
      note={COPY[limit].help}
      problem={problem}
      inline
    >
      <TextInput
        testID={`signals-limit-${limit}`}
        accessibilityLabel={COPY[limit].label}
        keyboardType="number-pad"
        value={text}
        onChangeText={setText}
        onBlur={commit}
        style={styles.input}
      />
    </Setting>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.gray950 },
  content: { padding: 16, paddingBottom: 32, gap: 12 },
  missing: { color: colors.gray500, padding: 16, fontSize: 14 },
  panel: {
    gap: 10,
    borderWidth: 1,
    borderColor: colors.gray800,
    borderRadius: 12,
    backgroundColor: colors.gray900,
    padding: 14,
  },
  setting: { gap: 6 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  title: { color: colors.gray200, fontSize: 15, fontWeight: '600' },
  label: { color: colors.gray200, fontSize: 14 },
  value: { color: colors.gray200, fontSize: 14 },
  note: { color: colors.gray500, fontSize: 12 },
  link: { color: colors.sky300, fontSize: 13 },
  error: { color: colors.red400, fontSize: 12 },
  warning: {
    color: colors.amber400,
    fontSize: 12,
    borderRadius: 8,
    padding: 8,
    backgroundColor: colors.amber900_40,
  },
  yesNo: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  disabled: { opacity: 0.5 },
  track: {
    width: 40,
    height: 22,
    borderRadius: 11,
    padding: 2,
    justifyContent: 'center',
    backgroundColor: colors.gray600,
  },
  trackOn: { backgroundColor: colors.emerald600, alignItems: 'flex-end' },
  thumb: { width: 18, height: 18, borderRadius: 9, backgroundColor: colors.white },
  input: {
    width: 80,
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 7,
    color: colors.white,
    fontSize: 14,
    textAlign: 'right',
  },
  confirm: {
    gap: 8,
    borderWidth: 1,
    borderColor: colors.amber400,
    borderRadius: 8,
    backgroundColor: colors.amber900_40,
    padding: 12,
  },
  confirmTitle: { color: colors.white, fontSize: 14, fontWeight: '600' },
  confirmText: { color: colors.gray200, fontSize: 13 },
  buttons: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  button: {
    borderWidth: 1,
    borderColor: colors.gray600,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  confirmButton: { backgroundColor: colors.amber400, borderColor: colors.amber400 },
  confirmButtonText: { color: colors.gray950, fontSize: 14, fontWeight: '600' },
});

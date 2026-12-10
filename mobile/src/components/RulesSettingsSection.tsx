import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import {
  ALWAYS_RULES_WARN_BYTES,
  PERSONAL_RULE_MAX_BODY_BYTES,
  PROJECT_RULES_DIR,
  alwaysOnBytes,
  proposeRuleSessionPrompt,
  ruleModeHint,
  ruleModeLabel,
  utf8Bytes,
  type PersonalRule,
  type ProjectRuleLoadError,
  type ProjectRuleSummary,
  type RuleMatchResponse,
} from '@shared/utils/projectRules';
import { formatRuleBytes, ruleSourceLabel } from '@shared/utils/contextUsage';
import { api } from '../utils/api';
import { colors } from '../theme/colors';
import {
  EMPTY_RULE_FORM,
  canSaveRuleForm,
  ruleFormCreateInput,
  ruleFormFields,
  ruleFormFor,
  ruleFormMode,
  ruleFormSize,
  type RuleFormState,
} from './RulesSettingsForm';

export interface RulesSettingsSectionProps {
  projectId: string;
  /** Agent the Propose to project session runs as; the button hides without one. */
  proposeAgentId?: string | null;
  /** Called with the session Propose to project started, to open it. */
  onSessionStarted?: (session: { id: string; agent_id: string }) => void;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function ErrorBox({ message, testID }: { message: string; testID: string }) {
  return (
    <View testID={testID} style={styles.errorBox}>
      <Text style={styles.errorText}>{message}</Text>
    </View>
  );
}

function ModeBadge({ mode }: { mode: PersonalRule['mode'] }) {
  return (
    <View style={styles.badge}>
      <Text style={styles.badgeText}>{ruleModeLabel(mode)}</Text>
    </View>
  );
}

function PersonalRuleForm({
  initial,
  saving,
  error,
  onCancel,
  onSave,
}: {
  initial: RuleFormState;
  saving: boolean;
  error: string | null;
  onCancel: () => void;
  onSave: (form: RuleFormState) => void;
}) {
  const [form, setForm] = useState(initial);
  const set = <K extends keyof RuleFormState>(key: K, value: RuleFormState[K]) =>
    setForm((f) => ({ ...f, [key]: value }));
  const mode = ruleFormMode(form);
  const { bytes, overCap } = ruleFormSize(form);
  const canSave = canSaveRuleForm(form, saving);
  const editing = form.id !== null;

  return (
    <View testID="personal-rule-form" style={styles.card}>
      <Text style={styles.fieldLabel}>Name</Text>
      <TextInput
        testID="personal-rule-name"
        accessibilityLabel="Rule name"
        style={[styles.input, styles.mono]}
        value={form.name}
        editable={!saving}
        autoCapitalize="none"
        autoCorrect={false}
        placeholder="terse-commits"
        placeholderTextColor={colors.gray600}
        onChangeText={(v: string) => set('name', v)}
      />

      <Text style={styles.fieldLabel}>Applies to</Text>
      <View style={styles.chipRow}>
        {(
          [
            ['project', 'This project'],
            ['all', 'All my projects'],
          ] as const
        ).map(([value, label]) => (
          <TouchableOpacity
            key={value}
            testID={`personal-rule-scope-${value}`}
            accessibilityState={{ selected: form.scope === value, disabled: editing || saving }}
            disabled={editing || saving}
            onPress={() => set('scope', value)}
            style={[
              styles.chip,
              form.scope === value && styles.chipActive,
              editing && styles.disabled,
            ]}
          >
            <Text style={[styles.chipText, form.scope === value && styles.chipTextActive]}>
              {label}
            </Text>
          </TouchableOpacity>
        ))}
      </View>
      {editing && (
        <Text style={styles.hint}>
          A rule cannot move between scopes. Create a new one instead.
        </Text>
      )}

      <Text style={styles.fieldLabel}>Description (lets the agent decide when to load it)</Text>
      <TextInput
        testID="personal-rule-description"
        accessibilityLabel="Rule description"
        style={styles.input}
        value={form.description}
        editable={!saving}
        placeholderTextColor={colors.gray600}
        onChangeText={(v: string) => set('description', v)}
      />

      <Text style={styles.fieldLabel}>Globs (comma separated, e.g. client/**/*.tsx, *.css)</Text>
      <TextInput
        testID="personal-rule-globs"
        accessibilityLabel="Rule globs"
        style={[styles.input, styles.mono]}
        value={form.globs}
        editable={!saving}
        autoCapitalize="none"
        autoCorrect={false}
        placeholderTextColor={colors.gray600}
        onChangeText={(v: string) => set('globs', v)}
      />

      <View style={styles.switchRow}>
        <Text style={styles.switchLabel}>Always apply</Text>
        <Switch
          testID="personal-rule-always"
          accessibilityLabel="Always apply"
          value={form.alwaysApply}
          disabled={saving}
          onValueChange={(v: boolean) => set('alwaysApply', v)}
          trackColor={{ true: colors.blue600, false: colors.gray600 }}
        />
      </View>

      <Text testID="personal-rule-mode" style={styles.hint}>
        Mode: <Text style={styles.strong}>{ruleModeLabel(mode)}</Text>. {ruleModeHint(mode)}
      </Text>

      <Text style={styles.fieldLabel}>Rule text</Text>
      <TextInput
        testID="personal-rule-body"
        accessibilityLabel="Rule text"
        style={[styles.input, styles.mono, styles.textArea]}
        value={form.body}
        editable={!saving}
        multiline
        autoCapitalize="none"
        textAlignVertical="top"
        onChangeText={(v: string) => set('body', v)}
      />
      <Text testID="personal-rule-size" style={[styles.hint, overCap && styles.errorText]}>
        {formatRuleBytes(bytes)} of {formatRuleBytes(PERSONAL_RULE_MAX_BODY_BYTES)}
        {overCap ? '. Shorten the text to save.' : ''}
      </Text>

      {error && <ErrorBox testID="personal-rule-save-error" message={error} />}

      <View style={styles.buttonRow}>
        <TouchableOpacity
          testID="personal-rule-save"
          disabled={!canSave}
          accessibilityState={{ disabled: !canSave }}
          onPress={() => onSave(form)}
          style={[styles.primaryBtn, !canSave && styles.disabled]}
        >
          {saving && <ActivityIndicator size="small" color={colors.white} />}
          <Text style={styles.primaryBtnText}>{editing ? 'Save rule' : 'Create rule'}</Text>
        </TouchableOpacity>
        <TouchableOpacity testID="personal-rule-cancel" onPress={onCancel} style={styles.ghostBtn}>
          <Text style={styles.ghostBtnText}>Cancel</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

/** Project settings: committed rules (read-only) and the caller's personal rules. */
export default function RulesSettingsSection({
  projectId,
  proposeAgentId = null,
  onSessionStarted,
}: RulesSettingsSectionProps) {
  const [loading, setLoading] = useState(true);
  const [committed, setCommitted] = useState<ProjectRuleSummary[]>([]);
  const [loadErrors, setLoadErrors] = useState<ProjectRuleLoadError[]>([]);
  const [committedError, setCommittedError] = useState<string | null>(null);
  const [personal, setPersonal] = useState<PersonalRule[]>([]);
  const [personalError, setPersonalError] = useState<string | null>(null);
  const [openRule, setOpenRule] = useState<string | null>(null);
  const [bodies, setBodies] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [bodyError, setBodyError] = useState<string | null>(null);
  const [form, setForm] = useState<RuleFormState | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [testPath, setTestPath] = useState('');
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<RuleMatchResponse | null>(null);
  const [testError, setTestError] = useState<string | null>(null);
  const seq = useRef(0);

  const load = useCallback(async () => {
    const mine = ++seq.current;
    setLoading(true);
    // Called inside then() so a call that throws is reported like one that rejects.
    const [c, p] = await Promise.allSettled([
      Promise.resolve().then(() => api.getProjectRules(projectId)),
      Promise.resolve().then(() => api.listPersonalRules(projectId)),
    ]);
    if (mine !== seq.current) return;
    if (c.status === 'fulfilled') {
      setCommitted(c.value.rules);
      setLoadErrors(c.value.errors);
      setCommittedError(null);
    } else {
      setCommitted([]);
      setLoadErrors([]);
      setCommittedError(errorText(c.reason));
    }
    if (p.status === 'fulfilled') {
      setPersonal(p.value.rules);
      setPersonalError(null);
    } else {
      setPersonal([]);
      setPersonalError(errorText(p.reason));
    }
    setLoading(false);
  }, [projectId]);

  useEffect(() => {
    setOpenRule(null);
    setBodies(new Map());
    setForm(null);
    setTestResult(null);
    void load();
  }, [load]);

  const totalAlways = useMemo(() => alwaysOnBytes(committed, personal), [committed, personal]);

  const toggleBody = async (name: string) => {
    setBodyError(null);
    if (openRule === name) {
      setOpenRule(null);
      return;
    }
    setOpenRule(name);
    if (bodies.has(name)) return;
    try {
      const res = await api.getProjectRule(projectId, name);
      setBodies((b) => new Map(b).set(name, res.rule.body));
    } catch (err) {
      setBodyError(errorText(err));
    }
  };

  const save = async (f: RuleFormState) => {
    setSaving(true);
    setSaveError(null);
    try {
      const saved = f.id
        ? await api.updatePersonalRule(projectId, f.id, ruleFormFields(f))
        : await api.createPersonalRule(projectId, ruleFormCreateInput(f, projectId));
      setPersonal((rules) =>
        f.id ? rules.map((r) => (r.id === saved.id ? saved : r)) : [...rules, saved],
      );
      setForm((open) => (open?.id === f.id ? null : open));
    } catch (err) {
      setSaveError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  const toggleEnabled = async (rule: PersonalRule) => {
    setBusyId(rule.id);
    setActionError(null);
    try {
      const saved = await api.updatePersonalRule(projectId, rule.id, { enabled: !rule.enabled });
      setPersonal((rules) => rules.map((r) => (r.id === saved.id ? saved : r)));
    } catch (err) {
      setActionError(errorText(err));
    } finally {
      setBusyId(null);
    }
  };

  const doRemove = async (rule: PersonalRule) => {
    setBusyId(rule.id);
    setActionError(null);
    try {
      await api.deletePersonalRule(projectId, rule.id);
      setPersonal((rules) => rules.filter((r) => r.id !== rule.id));
      setForm((open) => (open?.id === rule.id ? null : open));
    } catch (err) {
      setActionError(errorText(err));
    } finally {
      setBusyId(null);
    }
  };

  const remove = (rule: PersonalRule) => {
    Alert.alert('Delete rule', `Delete your personal rule "${rule.name}"?`, [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Delete', style: 'destructive', onPress: () => void doRemove(rule) },
    ]);
  };

  const propose = async (rule: PersonalRule) => {
    if (!proposeAgentId) return;
    setBusyId(rule.id);
    setActionError(null);
    try {
      const session = await api.createSession(proposeAgentId, `Add rule ${rule.name}`, {
        seedMessage: proposeRuleSessionPrompt(rule),
        autoStart: true,
        buildMode: true,
      });
      onSessionStarted?.(session);
    } catch (err) {
      setActionError(errorText(err));
    } finally {
      setBusyId(null);
    }
  };

  const runTest = async () => {
    const p = testPath.trim();
    if (!p) return;
    setTesting(true);
    setTestError(null);
    try {
      setTestResult(await api.matchProjectRules(projectId, p));
    } catch (err) {
      setTestResult(null);
      setTestError(errorText(err));
    } finally {
      setTesting(false);
    }
  };

  return (
    <View testID={`rules-settings-${projectId}`}>
      <Text style={styles.title}>Rules</Text>
      <Text style={styles.hint}>
        Instructions agents follow in this project. Committed rules live in the repo under{' '}
        <Text style={styles.mono}>{PROJECT_RULES_DIR}</Text> (and the Cursor, Claude, CLAUDE.md and
        AGENTS.md files the Hub also reads). Personal rules are yours only, stored in the Hub, and
        never touch the repo.
      </Text>

      {loading ? (
        <View style={styles.loadingRow}>
          <ActivityIndicator size="small" color={colors.gray400} />
          <Text style={styles.hint}>Loading rules...</Text>
        </View>
      ) : (
        <>
          <Text testID="rules-always-total" style={[styles.hint, styles.sectionGap]}>
            Always-on rules: {formatRuleBytes(totalAlways)} of the{' '}
            {formatRuleBytes(ALWAYS_RULES_WARN_BYTES)} budget, sent on every turn.
          </Text>
          {totalAlways > ALWAYS_RULES_WARN_BYTES && (
            <View testID="rules-always-warning" style={styles.warnBox}>
              <Text style={styles.warnText}>
                Over budget. Give some rules globs or a description so they load only when relevant.
              </Text>
            </View>
          )}

          <Text style={styles.subTitle}>Committed rules</Text>
          {committedError ? (
            <ErrorBox testID="rules-committed-error" message={committedError} />
          ) : committed.length === 0 ? (
            <Text testID="rules-committed-empty" style={styles.hint}>
              No committed rules yet.
            </Text>
          ) : (
            <View testID="rules-committed-list" style={styles.list}>
              {committed.map((r) => (
                <View key={r.name} testID={`rules-committed-row-${r.name}`} style={styles.row}>
                  <TouchableOpacity
                    testID={`rules-view-${r.name}`}
                    accessibilityState={{ expanded: openRule === r.name }}
                    onPress={() => void toggleBody(r.name)}
                  >
                    <Text style={[styles.mono, styles.rowName]}>{r.name}</Text>
                  </TouchableOpacity>
                  <View style={styles.metaRow}>
                    <ModeBadge mode={r.mode} />
                    <Text style={styles.meta}>{ruleSourceLabel(r.source)}</Text>
                    <Text style={styles.meta}>{formatRuleBytes(r.bytes)}</Text>
                  </View>
                  <Text style={[styles.meta, styles.mono]}>{r.path}</Text>
                  {r.description ? <Text style={styles.meta}>{r.description}</Text> : null}
                  {r.globs.length > 0 && (
                    <Text style={[styles.meta, styles.mono]}>{r.globs.join(', ')}</Text>
                  )}
                  {r.parseError ? (
                    <Text testID={`rules-parse-error-${r.name}`} style={styles.errorText}>
                      {r.parseError}. Loaded as manual.
                    </Text>
                  ) : null}
                  {openRule === r.name &&
                    (bodies.has(r.name) ? (
                      <Text testID={`rules-body-${r.name}`} style={[styles.mono, styles.bodyBox]}>
                        {bodies.get(r.name)}
                      </Text>
                    ) : bodyError ? (
                      <ErrorBox testID="rules-body-error" message={bodyError} />
                    ) : (
                      <ActivityIndicator size="small" color={colors.gray500} />
                    ))}
                </View>
              ))}
            </View>
          )}
          {loadErrors.map((e) => (
            <ErrorBox
              key={e.path}
              testID={`rules-load-error-${e.path}`}
              message={`${e.path}: ${e.message}`}
            />
          ))}
          <Text style={styles.hint}>
            Change committed rules in the repo, through a session. Claude Code loads CLAUDE.md and
            .claude/rules itself, and Cursor loads .cursor/rules and AGENTS.md, so the Hub does not
            send those twice.
          </Text>

          <View style={styles.headerRow}>
            <Text style={styles.subTitle}>My personal rules</Text>
            {!form && !personalError && (
              <TouchableOpacity
                testID="personal-rule-new"
                onPress={() => {
                  setSaveError(null);
                  setForm(EMPTY_RULE_FORM);
                }}
                style={styles.smallBtn}
              >
                <Text style={styles.smallBtnText}>+ New rule</Text>
              </TouchableOpacity>
            )}
          </View>
          {personalError ? (
            <ErrorBox testID="rules-personal-error" message={personalError} />
          ) : (
            <>
              {form && (
                <PersonalRuleForm
                  key={form.id ?? 'new'}
                  initial={form}
                  saving={saving}
                  error={saveError}
                  onCancel={() => setForm(null)}
                  onSave={(f) => void save(f)}
                />
              )}
              {personal.length === 0 && !form && (
                <Text testID="rules-personal-empty" style={styles.hint}>
                  No personal rules. They apply only to your own sessions.
                </Text>
              )}
              {personal.length > 0 && (
                <View style={styles.list}>
                  {personal.map((r) => {
                    const locked = busyId === r.id || (saving && form?.id === r.id);
                    return (
                      <View key={r.id} testID={`personal-rule-row-${r.id}`} style={styles.row}>
                        <View style={styles.personalHead}>
                          <Switch
                            testID={`personal-rule-enabled-${r.id}`}
                            accessibilityLabel={`Enable ${r.name}`}
                            value={r.enabled}
                            disabled={locked}
                            onValueChange={() => void toggleEnabled(r)}
                            trackColor={{ true: colors.emerald600, false: colors.gray600 }}
                          />
                          <Text
                            style={[
                              styles.mono,
                              styles.rowName,
                              !r.enabled && styles.rowNameDisabled,
                            ]}
                          >
                            {r.name}
                          </Text>
                        </View>
                        <View style={styles.metaRow}>
                          <ModeBadge mode={r.mode} />
                          <Text style={styles.meta}>
                            {r.projectId === null ? 'All my projects' : 'This project'}
                          </Text>
                          <Text style={styles.meta}>{formatRuleBytes(utf8Bytes(r.body))}</Text>
                        </View>
                        {r.description ? <Text style={styles.meta}>{r.description}</Text> : null}
                        {r.globs.length > 0 && (
                          <Text style={[styles.meta, styles.mono]}>{r.globs.join(', ')}</Text>
                        )}
                        <View style={styles.buttonRow}>
                          <TouchableOpacity
                            testID={`personal-rule-edit-${r.id}`}
                            disabled={saving || busyId === r.id}
                            onPress={() => {
                              setSaveError(null);
                              setForm(ruleFormFor(r));
                            }}
                            style={styles.smallBtn}
                          >
                            <Text style={styles.smallBtnText}>Edit</Text>
                          </TouchableOpacity>
                          {proposeAgentId && (
                            <TouchableOpacity
                              testID={`personal-rule-propose-${r.id}`}
                              disabled={locked}
                              onPress={() => void propose(r)}
                              style={styles.smallBtn}
                            >
                              <Text style={styles.smallBtnText}>Propose to project</Text>
                            </TouchableOpacity>
                          )}
                          <TouchableOpacity
                            testID={`personal-rule-delete-${r.id}`}
                            disabled={locked}
                            onPress={() => remove(r)}
                            style={styles.smallBtn}
                          >
                            <Text style={[styles.smallBtnText, styles.deleteText]}>Delete</Text>
                          </TouchableOpacity>
                        </View>
                      </View>
                    );
                  })}
                </View>
              )}
              {personal.length > 0 && !proposeAgentId && (
                <Text testID="rules-propose-unavailable" style={styles.hint}>
                  Propose to project needs a dev agent in a dev project, to run the Build session
                  that commits the rule.
                </Text>
              )}
              {actionError && (
                <ErrorBox testID="personal-rule-action-error" message={actionError} />
              )}
            </>
          )}

          <Text style={styles.subTitle}>Test a path</Text>
          <View style={styles.testRow}>
            <TextInput
              testID="rules-test-path"
              accessibilityLabel="File path to test"
              style={[styles.input, styles.mono, styles.testInput]}
              value={testPath}
              autoCapitalize="none"
              autoCorrect={false}
              placeholder="client/src/App.tsx"
              placeholderTextColor={colors.gray600}
              returnKeyType="search"
              onChangeText={setTestPath}
              onSubmitEditing={() => void runTest()}
            />
            <TouchableOpacity
              testID="rules-test-run"
              disabled={testing || !testPath.trim()}
              onPress={() => void runTest()}
              style={[styles.secondaryBtn, (testing || !testPath.trim()) && styles.disabled]}
            >
              {testing && <ActivityIndicator size="small" color={colors.gray200} />}
              <Text style={styles.secondaryBtnText}>Test</Text>
            </TouchableOpacity>
          </View>
          {testError && <ErrorBox testID="rules-test-error" message={testError} />}
          {testResult && (
            <View testID="rules-test-result">
              {testResult.rules.length === 0 ? (
                <Text style={styles.hint}>
                  No rules attach to <Text style={styles.mono}>{testResult.path}</Text>.
                </Text>
              ) : (
                <>
                  <Text style={styles.hint}>
                    Rules that attach when <Text style={styles.mono}>{testResult.path}</Text> is in
                    play:
                  </Text>
                  {testResult.rules.map((m) => (
                    <Text key={m.name} testID={`rules-test-match-${m.name}`} style={styles.meta}>
                      <Text style={[styles.mono, styles.strong]}>{m.name}</Text>{' '}
                      {m.reason === 'always' ? 'always applies' : `matches ${m.glob}`},{' '}
                      {ruleSourceLabel(m.source)}, {formatRuleBytes(m.bytes)}
                    </Text>
                  ))}
                </>
              )}
            </View>
          )}
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  title: { fontSize: 14, fontWeight: '600', color: colors.gray200, marginBottom: 4 },
  subTitle: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.gray400,
    marginTop: 16,
    marginBottom: 6,
  },
  sectionGap: { marginTop: 10 },
  hint: { fontSize: 12, color: colors.gray500, marginTop: 4 },
  strong: { color: colors.gray200 },
  mono: { fontFamily: 'monospace' },
  loadingRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 8 },
  list: { borderWidth: 1, borderColor: colors.gray800, borderRadius: 8 },
  row: {
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderBottomWidth: 1,
    borderBottomColor: colors.gray800,
    gap: 3,
  },
  rowName: { fontSize: 13, color: colors.gray200 },
  rowNameDisabled: { color: colors.gray500 },
  personalHead: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  metaRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 },
  meta: { fontSize: 11, color: colors.gray500 },
  badge: {
    backgroundColor: colors.gray800,
    borderRadius: 4,
    paddingHorizontal: 6,
    paddingVertical: 1,
  },
  badgeText: { fontSize: 11, color: colors.gray300 },
  bodyBox: {
    marginTop: 4,
    padding: 8,
    borderRadius: 6,
    backgroundColor: colors.gray900,
    fontSize: 11,
    color: colors.gray300,
  },
  errorBox: {
    marginTop: 6,
    padding: 8,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: colors.red900_50,
    backgroundColor: colors.red900_50,
  },
  errorText: { fontSize: 12, color: colors.red400 },
  warnBox: {
    marginTop: 6,
    padding: 8,
    borderRadius: 6,
    backgroundColor: colors.amber900_40,
  },
  warnText: { fontSize: 12, color: colors.amber400 },
  headerRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  card: {
    borderWidth: 1,
    borderColor: colors.gray800,
    borderRadius: 8,
    padding: 10,
    marginBottom: 8,
  },
  fieldLabel: { fontSize: 12, color: colors.gray400, marginTop: 8, marginBottom: 4 },
  input: {
    backgroundColor: colors.gray900,
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    color: colors.white,
    fontSize: 13,
  },
  textArea: { minHeight: 140 },
  chipRow: { flexDirection: 'row', gap: 8 },
  chip: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: colors.gray700,
  },
  chipActive: { borderColor: colors.blue600, backgroundColor: colors.gray800 },
  chipText: { fontSize: 12, color: colors.gray400 },
  chipTextActive: { color: colors.white },
  switchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: 8,
  },
  switchLabel: { fontSize: 13, color: colors.gray300 },
  buttonRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8, marginTop: 8 },
  primaryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: colors.blue600,
    borderRadius: 6,
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  primaryBtnText: { fontSize: 13, color: colors.white, fontWeight: '600' },
  ghostBtn: { paddingHorizontal: 12, paddingVertical: 7 },
  ghostBtnText: { fontSize: 13, color: colors.gray400 },
  secondaryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: colors.gray800,
    borderRadius: 6,
    paddingHorizontal: 12,
    paddingVertical: 9,
  },
  secondaryBtnText: { fontSize: 13, color: colors.gray200 },
  smallBtn: { paddingHorizontal: 6, paddingVertical: 4, borderRadius: 4 },
  smallBtnText: { fontSize: 12, color: colors.gray400 },
  deleteText: { color: colors.red400 },
  disabled: { opacity: 0.5 },
  testRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  testInput: { flex: 1 },
});

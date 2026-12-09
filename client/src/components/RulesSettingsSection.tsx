import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  BookOpen,
  GitPullRequestArrow,
  Loader2,
  Pencil,
  Plus,
  Search,
  Trash2,
} from 'lucide-react';
import {
  ALWAYS_RULES_WARN_BYTES,
  PERSONAL_RULE_MAX_BODY_BYTES,
  PROJECT_RULES_DIR,
  deriveRuleMode,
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

export interface RulesSettingsSectionProps {
  projectId: string;
  /** Agent the Propose to project session runs as; the button hides without one. */
  proposeAgentId?: string | null;
  /** Called with the session Propose to project started, to open it. */
  onSessionStarted?: (session: { id: string; agent_id: string }) => void;
}

const NON_BUILD_ROLES = new Set(['qa', 'reviewer', 'docs', 'skill-builder']);

/**
 * The agent a Propose to project Build session runs as: the dev agent, else
 * the first agent whose role builds. Null on a workflow project, which has no
 * Build sessions, or when no agent qualifies.
 */
export function proposeAgentIdFor(
  project:
    | { mode?: string | null; agents?: { id: string; role?: string | null }[] | null }
    | null
    | undefined,
): string | null {
  if (!project || project.mode === 'workflow') return null;
  const agents = project.agents ?? [];
  const role = (a: { role?: string | null }) => (a.role ?? '').trim().toLowerCase();
  const dev = agents.find((a) => role(a) === 'dev');
  if (dev) return dev.id;
  return agents.find((a) => !NON_BUILD_ROLES.has(role(a)))?.id ?? null;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Total bytes of always-on rules a session in this project carries: committed
 * ones plus the caller's enabled personal ones. A project rule and an
 * all-project rule with the same name count once, as the session does.
 */
export function alwaysOnBytes(
  committed: readonly ProjectRuleSummary[],
  personal: readonly PersonalRule[],
): number {
  let total = 0;
  for (const r of committed) if (r.mode === 'always') total += r.bytes;
  const byName = new Map<string, PersonalRule>();
  for (const r of personal) {
    if (!r.enabled) continue;
    const seen = byName.get(r.name);
    if (!seen || (seen.projectId === null && r.projectId !== null)) byName.set(r.name, r);
  }
  for (const r of byName.values()) if (r.mode === 'always') total += utf8Bytes(r.body);
  return total;
}

function ErrorBox({ message, testId }: { message: string; testId: string }) {
  return (
    <div
      data-testid={testId}
      className="flex items-start gap-1.5 rounded border border-red-900/60 bg-red-950/30 px-2 py-1.5 text-xs text-red-300"
    >
      <AlertCircle size={12} className="mt-0.5 shrink-0" />
      <span>{message}</span>
    </div>
  );
}

function ModeBadge({ mode }: { mode: PersonalRule['mode'] }) {
  return (
    <span
      title={ruleModeHint(mode)}
      className="rounded bg-gray-800 px-1.5 py-0.5 text-[11px] text-gray-300"
    >
      {ruleModeLabel(mode)}
    </span>
  );
}

interface FormState {
  id: string | null;
  name: string;
  scope: 'project' | 'all';
  description: string;
  globs: string;
  alwaysApply: boolean;
  body: string;
}

const EMPTY_FORM: FormState = {
  id: null,
  name: '',
  scope: 'project',
  description: '',
  globs: '',
  alwaysApply: false,
  body: '',
};

function PersonalRuleForm({
  initial,
  saving,
  error,
  onCancel,
  onSave,
}: {
  initial: FormState;
  saving: boolean;
  error: string | null;
  onCancel: () => void;
  onSave: (form: FormState) => void;
}) {
  const [form, setForm] = useState(initial);
  const set = <K extends keyof FormState>(key: K, value: FormState[K]) =>
    setForm((f) => ({ ...f, [key]: value }));
  const mode = deriveRuleMode({
    alwaysApply: form.alwaysApply,
    globs: form.globs.trim() ? [form.globs] : [],
    description: form.description,
  });
  const bodyBytes = utf8Bytes(form.body);
  const overCap = bodyBytes > PERSONAL_RULE_MAX_BODY_BYTES;
  const canSave = !saving && !overCap && !!form.name.trim() && !!form.body.trim();
  const editing = form.id !== null;
  const input =
    'w-full rounded border border-gray-700 bg-gray-900 px-2 py-1 text-xs text-gray-100 focus:border-gray-600 focus:outline-none';

  return (
    <form
      data-testid="personal-rule-form"
      className="space-y-2 rounded-lg border border-gray-800 p-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (canSave) onSave(form);
      }}
    >
      {/* Locked while saving: the response closes this form, so nothing typed meanwhile would survive. */}
      <fieldset disabled={saving} className="space-y-2">
        <div className="grid gap-2 sm:grid-cols-2">
          <label className="space-y-1 text-xs text-gray-400">
            <span>Name</span>
            <input
              aria-label="Rule name"
              className={`${input} font-mono`}
              value={form.name}
              placeholder="terse-commits"
              onChange={(e) => set('name', e.target.value)}
            />
          </label>
          <label className="space-y-1 text-xs text-gray-400">
            <span>Applies to</span>
            <select
              aria-label="Rule scope"
              className={input}
              value={form.scope}
              disabled={editing}
              title={editing ? 'A rule cannot move between scopes. Create a new one instead.' : ''}
              onChange={(e) => set('scope', e.target.value as FormState['scope'])}
            >
              <option value="project">This project</option>
              <option value="all">All my projects</option>
            </select>
          </label>
        </div>
        <label className="block space-y-1 text-xs text-gray-400">
          <span>Description (lets the agent decide when to load it)</span>
          <input
            aria-label="Rule description"
            className={input}
            value={form.description}
            onChange={(e) => set('description', e.target.value)}
          />
        </label>
        <label className="block space-y-1 text-xs text-gray-400">
          <span>Globs (comma separated, e.g. client/**/*.tsx, *.css)</span>
          <input
            aria-label="Rule globs"
            className={`${input} font-mono`}
            value={form.globs}
            onChange={(e) => set('globs', e.target.value)}
          />
        </label>
        <label className="flex items-center gap-2 text-xs text-gray-300">
          <input
            type="checkbox"
            aria-label="Always apply"
            checked={form.alwaysApply}
            onChange={(e) => set('alwaysApply', e.target.checked)}
          />
          Always apply
        </label>
        <p className="text-xs text-gray-400" data-testid="personal-rule-mode">
          Mode: <span className="text-gray-200">{ruleModeLabel(mode)}</span>. {ruleModeHint(mode)}
        </p>
        <label className="block space-y-1 text-xs text-gray-400">
          <span>Rule text</span>
          <textarea
            aria-label="Rule text"
            className={`${input} font-mono`}
            rows={8}
            value={form.body}
            onChange={(e) => set('body', e.target.value)}
          />
        </label>
        <p
          data-testid="personal-rule-size"
          className={`text-xs ${overCap ? 'text-red-300' : 'text-gray-500'}`}
        >
          {formatRuleBytes(bodyBytes)} of {formatRuleBytes(PERSONAL_RULE_MAX_BODY_BYTES)}
          {overCap ? '. Shorten the text to save.' : ''}
        </p>
        {error && <ErrorBox testId="personal-rule-save-error" message={error} />}
        <div className="flex items-center gap-2">
          <button
            type="submit"
            data-testid="personal-rule-save"
            disabled={!canSave}
            className="inline-flex items-center gap-1 rounded-md bg-blue-600 px-2.5 py-1 text-xs text-white hover:bg-blue-500 disabled:opacity-60"
          >
            {saving && <Loader2 size={12} className="animate-spin" />}
            {editing ? 'Save rule' : 'Create rule'}
          </button>
          <button
            type="button"
            onClick={onCancel}
            className="rounded-md px-2.5 py-1 text-xs text-gray-400 hover:bg-gray-800 hover:text-gray-200"
          >
            Cancel
          </button>
        </div>
      </fieldset>
    </form>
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
  const [form, setForm] = useState<FormState | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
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

  const save = async (f: FormState) => {
    setSaving(true);
    setSaveError(null);
    const fields = {
      name: f.name.trim(),
      description: f.description.trim() || null,
      globs: f.globs,
      alwaysApply: f.alwaysApply,
      body: f.body,
    };
    try {
      const saved = f.id
        ? await api.updatePersonalRule(projectId, f.id, fields)
        : await api.createPersonalRule(projectId, {
            ...fields,
            projectId: f.scope === 'project' ? projectId : null,
          });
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
      const saved = await api.updatePersonalRule(projectId, rule.id, {
        enabled: !rule.enabled,
      });
      setPersonal((rules) => rules.map((r) => (r.id === saved.id ? saved : r)));
    } catch (err) {
      setActionError(errorText(err));
    } finally {
      setBusyId(null);
    }
  };

  const remove = async (rule: PersonalRule) => {
    if (confirmDelete !== rule.id) {
      setConfirmDelete(rule.id);
      return;
    }
    setConfirmDelete(null);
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

  const editForm = (rule: PersonalRule): FormState => ({
    id: rule.id,
    name: rule.name,
    scope: rule.projectId === null ? 'all' : 'project',
    description: rule.description ?? '',
    globs: rule.globs.join(', '),
    alwaysApply: rule.alwaysApply,
    body: rule.body,
  });

  const smallButton =
    'inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs text-gray-400 hover:bg-gray-800 hover:text-gray-200 disabled:opacity-50';

  return (
    <div className="space-y-4" data-testid={`rules-settings-${projectId}`}>
      <div>
        <h5 className="mb-1 flex items-center gap-1.5 text-xs font-medium text-gray-300">
          <BookOpen size={12} /> Rules
        </h5>
        <p className="text-xs text-gray-500">
          Instructions agents follow in this project. Committed rules live in the repo under{' '}
          <code className="font-mono">{PROJECT_RULES_DIR}</code> (and the Cursor, Claude, CLAUDE.md
          and AGENTS.md files the Hub also reads). Personal rules are yours only, stored in the Hub,
          and never touch the repo.
        </p>
      </div>

      {loading ? (
        <div className="flex items-center gap-2 py-2 text-xs text-gray-400">
          <Loader2 size={12} className="animate-spin" />
          Loading rules...
        </div>
      ) : (
        <>
          <div data-testid="rules-always-total" className="text-xs text-gray-400">
            Always-on rules: {formatRuleBytes(totalAlways)} of the{' '}
            {formatRuleBytes(ALWAYS_RULES_WARN_BYTES)} budget, sent on every turn.
            {totalAlways > ALWAYS_RULES_WARN_BYTES && (
              <div
                data-testid="rules-always-warning"
                className="mt-1 flex items-start gap-1.5 rounded border border-amber-900/60 bg-amber-950/30 px-2 py-1.5 text-amber-300"
              >
                <AlertTriangle size={12} className="mt-0.5 shrink-0" />
                <span>
                  Over budget. Give some rules globs or a description so they load only when
                  relevant.
                </span>
              </div>
            )}
          </div>

          <div className="space-y-2">
            <h6 className="text-xs font-medium text-gray-400">Committed rules</h6>
            {committedError ? (
              <ErrorBox testId="rules-committed-error" message={committedError} />
            ) : committed.length === 0 ? (
              <p className="text-xs text-gray-500" data-testid="rules-committed-empty">
                No committed rules yet.
              </p>
            ) : (
              <div className="overflow-x-auto rounded-lg border border-gray-800">
                <table className="w-full text-left text-xs" data-testid="rules-committed-list">
                  <thead className="border-b border-gray-800 text-gray-500">
                    <tr>
                      <th className="px-2 py-1.5 font-normal">Name</th>
                      <th className="px-2 py-1.5 font-normal">Source</th>
                      <th className="px-2 py-1.5 font-normal">Mode</th>
                      <th className="px-2 py-1.5 font-normal">Size</th>
                    </tr>
                  </thead>
                  <tbody>
                    {committed.map((r) => (
                      <tr
                        key={r.name}
                        data-testid={`rules-committed-row-${r.name}`}
                        className="border-b border-gray-800 align-top last:border-b-0"
                      >
                        <td className="px-2 py-1.5">
                          <button
                            type="button"
                            data-testid={`rules-view-${r.name}`}
                            onClick={() => void toggleBody(r.name)}
                            className="font-mono text-gray-200 hover:underline"
                            aria-expanded={openRule === r.name}
                          >
                            {r.name}
                          </button>
                          <div className="font-mono text-[11px] text-gray-500">{r.path}</div>
                          {r.description && <div className="text-gray-500">{r.description}</div>}
                          {r.globs.length > 0 && (
                            <div className="font-mono text-[11px] text-gray-500">
                              {r.globs.join(', ')}
                            </div>
                          )}
                          {r.parseError && (
                            <div className="mt-1 text-red-300">
                              {r.parseError}. Loaded as manual.
                            </div>
                          )}
                          {openRule === r.name &&
                            (bodies.has(r.name) ? (
                              <pre
                                data-testid={`rules-body-${r.name}`}
                                className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap rounded bg-gray-900 p-2 font-mono text-[11px] text-gray-300"
                              >
                                {bodies.get(r.name)}
                              </pre>
                            ) : bodyError ? (
                              <ErrorBox testId="rules-body-error" message={bodyError} />
                            ) : (
                              <Loader2 size={12} className="mt-1 animate-spin text-gray-500" />
                            ))}
                        </td>
                        <td className="px-2 py-1.5 text-gray-400">{ruleSourceLabel(r.source)}</td>
                        <td className="px-2 py-1.5">
                          <ModeBadge mode={r.mode} />
                        </td>
                        <td className="px-2 py-1.5 text-gray-400">{formatRuleBytes(r.bytes)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {loadErrors.map((e) => (
              <ErrorBox
                key={e.path}
                testId={`rules-load-error-${e.path}`}
                message={`${e.path}: ${e.message}`}
              />
            ))}
            <p className="text-xs text-gray-500">
              Change committed rules in the repo, through a session. Claude Code loads CLAUDE.md and
              .claude/rules itself, and Cursor loads .cursor/rules and AGENTS.md, so the Hub does
              not send those twice.
            </p>
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <h6 className="text-xs font-medium text-gray-400">My personal rules</h6>
              {!form && !personalError && (
                <button
                  type="button"
                  data-testid="personal-rule-new"
                  onClick={() => {
                    setSaveError(null);
                    setForm(EMPTY_FORM);
                  }}
                  className={smallButton}
                >
                  <Plus size={12} /> New rule
                </button>
              )}
            </div>
            {personalError ? (
              <ErrorBox testId="rules-personal-error" message={personalError} />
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
                  <p className="text-xs text-gray-500" data-testid="rules-personal-empty">
                    No personal rules. They apply only to your own sessions.
                  </p>
                )}
                {personal.length > 0 && (
                  <ul className="divide-y divide-gray-800 rounded-lg border border-gray-800">
                    {personal.map((r) => (
                      <li
                        key={r.id}
                        data-testid={`personal-rule-row-${r.id}`}
                        className="flex flex-wrap items-start gap-2 px-2 py-1.5 text-xs"
                      >
                        <label className="mt-0.5 flex items-center" title="Enabled">
                          <input
                            type="checkbox"
                            aria-label={`Enable ${r.name}`}
                            checked={r.enabled}
                            disabled={busyId === r.id || (saving && form?.id === r.id)}
                            onChange={() => void toggleEnabled(r)}
                          />
                        </label>
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span
                              className={`font-mono ${r.enabled ? 'text-gray-200' : 'text-gray-500'}`}
                            >
                              {r.name}
                            </span>
                            <ModeBadge mode={r.mode} />
                            <span className="text-gray-500">
                              {r.projectId === null ? 'All my projects' : 'This project'}
                            </span>
                            <span className="text-gray-500">
                              {formatRuleBytes(utf8Bytes(r.body))}
                            </span>
                          </div>
                          {r.description && <div className="text-gray-500">{r.description}</div>}
                          {r.globs.length > 0 && (
                            <div className="font-mono text-[11px] text-gray-500">
                              {r.globs.join(', ')}
                            </div>
                          )}
                        </div>
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            className={smallButton}
                            data-testid={`personal-rule-edit-${r.id}`}
                            disabled={saving || busyId === r.id}
                            onClick={() => {
                              setSaveError(null);
                              setForm(editForm(r));
                            }}
                          >
                            <Pencil size={12} /> Edit
                          </button>
                          {proposeAgentId && (
                            <button
                              type="button"
                              className={smallButton}
                              data-testid={`personal-rule-propose-${r.id}`}
                              disabled={busyId === r.id || (saving && form?.id === r.id)}
                              title={`Start a session that commits this rule as ${PROJECT_RULES_DIR}/${r.name}.md`}
                              onClick={() => void propose(r)}
                            >
                              <GitPullRequestArrow size={12} /> Propose to project
                            </button>
                          )}
                          <button
                            type="button"
                            className={`${smallButton} ${confirmDelete === r.id ? 'text-red-300' : ''}`}
                            data-testid={`personal-rule-delete-${r.id}`}
                            disabled={busyId === r.id || (saving && form?.id === r.id)}
                            onClick={() => void remove(r)}
                          >
                            <Trash2 size={12} /> {confirmDelete === r.id ? 'Confirm' : 'Delete'}
                          </button>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
                {personal.length > 0 && !proposeAgentId && (
                  <p className="text-xs text-gray-500" data-testid="rules-propose-unavailable">
                    Propose to project needs a dev agent in a dev project, to run the Build session
                    that commits the rule.
                  </p>
                )}
                {actionError && (
                  <ErrorBox testId="personal-rule-action-error" message={actionError} />
                )}
              </>
            )}
          </div>

          <div className="space-y-2">
            <h6 className="text-xs font-medium text-gray-400">Test a path</h6>
            <form
              className="flex items-center gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                void runTest();
              }}
            >
              <input
                aria-label="File path to test"
                data-testid="rules-test-path"
                value={testPath}
                placeholder="client/src/App.tsx"
                onChange={(e) => setTestPath(e.target.value)}
                className="min-w-0 flex-1 rounded border border-gray-700 bg-gray-900 px-2 py-1 font-mono text-xs text-gray-100 focus:border-gray-600 focus:outline-none"
              />
              <button
                type="submit"
                data-testid="rules-test-run"
                disabled={testing || !testPath.trim()}
                className="inline-flex items-center gap-1 rounded-md bg-gray-800 px-2.5 py-1 text-xs text-gray-200 hover:bg-gray-700 disabled:opacity-60"
              >
                {testing ? <Loader2 size={12} className="animate-spin" /> : <Search size={12} />}
                Test
              </button>
            </form>
            {testError && <ErrorBox testId="rules-test-error" message={testError} />}
            {testResult && (
              <div data-testid="rules-test-result" className="text-xs">
                {testResult.rules.length === 0 ? (
                  <p className="text-gray-500">
                    No rules attach to <code className="font-mono">{testResult.path}</code>.
                  </p>
                ) : (
                  <>
                    <p className="text-gray-400">
                      Rules that attach when <code className="font-mono">{testResult.path}</code> is
                      in play:
                    </p>
                    <ul className="mt-1 space-y-0.5">
                      {testResult.rules.map((m) => (
                        <li key={m.name} data-testid={`rules-test-match-${m.name}`}>
                          <span className="font-mono text-gray-200">{m.name}</span>{' '}
                          <span className="text-gray-500">
                            {m.reason === 'always' ? 'always applies' : `matches ${m.glob}`},{' '}
                            {ruleSourceLabel(m.source)}, {formatRuleBytes(m.bytes)}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </>
                )}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}

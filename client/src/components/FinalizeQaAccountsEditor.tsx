import { useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { api, type QaEnvironmentWire } from '../utils/api';
import {
  QA_MAIN_ACCOUNT_HINT,
  QA_MAIN_ACCOUNT_LABEL,
  draftFromQaEnvironment,
  emptyQaAccount,
  mainQaAccount,
  QA_PASSWORD_MASK,
  qaEnvironmentDraftToInput,
  validateQaEnvironmentDraft,
  type QaAccountDraft,
  type QaEnvironmentDraft,
} from '@shared/utils/qaEnvironments';

const inputClass =
  'w-full rounded-md border border-gray-700 bg-gray-950 px-2 py-1.5 text-sm text-gray-100 focus:border-blue-500 focus:outline-none';

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function AccountRow({
  account,
  index,
  main,
  onMakeMain,
  onChange,
  onRemove,
}: {
  account: QaAccountDraft;
  index: number;
  /** Whether it is the one Finalize QA signs in with first. */
  main: boolean;
  /** Absent when it is the only account. */
  onMakeMain?: () => void;
  onChange: (patch: Partial<QaAccountDraft>) => void;
  onRemove: () => void;
}) {
  const savedPassword = account.password === QA_PASSWORD_MASK;
  return (
    <div
      className="grid grid-cols-1 gap-2 rounded-md border border-gray-800 p-2 md:grid-cols-[1fr_1.4fr_1.2fr_auto]"
      data-testid="qa-env-account"
    >
      <input
        className={inputClass}
        aria-label={`Account ${index + 1} label`}
        placeholder="Label (e.g. Admin)"
        value={account.label}
        onChange={(e) => onChange({ label: e.target.value })}
      />
      <input
        className={inputClass}
        aria-label={`Account ${index + 1} username`}
        placeholder="Username or email"
        autoComplete="off"
        value={account.username}
        onChange={(e) => onChange({ username: e.target.value })}
      />
      <input
        className={inputClass}
        type="password"
        aria-label={`Account ${index + 1} password`}
        placeholder="Password"
        autoComplete="new-password"
        value={account.password}
        title={savedPassword ? 'Saved. Type to replace it, or clear it to remove it.' : undefined}
        onFocus={(e) => savedPassword && e.target.select()}
        onChange={(e) => onChange({ password: e.target.value })}
      />
      <button
        type="button"
        aria-label={`Remove account ${index + 1}`}
        onClick={onRemove}
        className="self-center rounded p-1 text-gray-500 hover:bg-gray-800 hover:text-red-400"
      >
        <Trash2 size={14} />
      </button>
      <input
        className={`${inputClass} md:col-span-3`}
        aria-label={`Account ${index + 1} notes`}
        placeholder="Notes (role, permissions, 2FA, what it can see)"
        value={account.notes}
        onChange={(e) => onChange({ notes: e.target.value })}
      />
      {onMakeMain && (
        <label className="inline-flex w-fit items-center gap-2 text-xs text-gray-300 md:col-span-3">
          <input
            type="radio"
            aria-label={`Account ${index + 1} is the main account`}
            checked={main}
            onChange={onMakeMain}
            className="h-3.5 w-3.5 accent-blue-500"
          />
          {QA_MAIN_ACCOUNT_LABEL}
        </label>
      )}
    </div>
  );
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

  const remove = async () => {
    if (!draft.id) return onDeleted();
    if (!window.confirm(`Delete "${draft.name}" and its test accounts?`)) return;
    try {
      await api.deleteQaEnvironment(projectId, draft.id);
      onDeleted();
    } catch (e) {
      setError(errorText(e));
    }
  };

  return (
    <section
      className="rounded-lg border border-gray-800 bg-gray-900/40 p-3"
      data-testid="qa-env-editor"
    >
      <fieldset disabled={saving} className="m-0 flex min-w-0 flex-col gap-3 border-0 p-0">
        <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
          <label className="flex flex-col gap-1 text-xs text-gray-400">
            Name
            <input
              className={inputClass}
              placeholder="Staging"
              value={draft.name}
              onChange={(e) => update({ name: e.target.value })}
            />
          </label>
          <p className="self-end text-xs text-gray-500" data-testid="qa-env-finalize">
            Used only by Finalize QA, which starts a fresh environment for each run.
          </p>
        </div>
        <label className="flex flex-col gap-1 text-xs text-gray-400">
          Notes about the app
          <textarea
            className={`${inputClass} min-h-[72px]`}
            placeholder="Build or version, seed data, feature flags, rate limits, anything a tester should know."
            value={draft.notes}
            onChange={(e) => update({ notes: e.target.value })}
          />
        </label>
        <div className="flex flex-col gap-2">
          <div className="text-xs text-gray-400">Test accounts</div>
          {draft.accounts.length > 1 && (
            <p className="text-xs text-gray-500">{QA_MAIN_ACCOUNT_HINT}</p>
          )}
          {draft.accounts.map((a, i) => (
            <AccountRow
              key={a.key}
              account={a}
              index={i}
              main={a === mainQaAccount(draft.accounts)}
              onMakeMain={
                draft.accounts.length > 1
                  ? () =>
                      update({
                        accounts: draft.accounts.map((x) => ({ ...x, main: x.key === a.key })),
                      })
                  : undefined
              }
              onChange={(patch) => updateAccount(a.key, patch)}
              onRemove={() => update({ accounts: draft.accounts.filter((x) => x.key !== a.key) })}
            />
          ))}
          <button
            type="button"
            onClick={() => update({ accounts: [...draft.accounts, emptyQaAccount()] })}
            className="inline-flex w-fit items-center gap-1 rounded-md border border-gray-700 px-2 py-1 text-xs text-gray-300 hover:bg-gray-800"
          >
            <Plus size={12} />
            Add account
          </button>
        </div>
        {error && <div className="text-sm text-red-400">{error}</div>}
        <div className="flex items-center gap-2">
          <button
            type="button"
            data-testid="qa-env-save"
            disabled={saving || !dirty}
            onClick={() => void save()}
            className="rounded-md bg-blue-600 px-3 py-1 text-xs text-white hover:bg-blue-500 disabled:opacity-50"
          >
            {saving ? 'Saving…' : draft.id ? 'Save' : 'Create'}
          </button>
          <button
            type="button"
            onClick={() => void remove()}
            className="ml-auto rounded-md px-2 py-1 text-xs text-gray-400 hover:bg-gray-800 hover:text-red-400"
          >
            {draft.id ? 'Delete' : 'Discard'}
          </button>
        </div>
      </fieldset>
    </section>
  );
}

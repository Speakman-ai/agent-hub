import { useState } from 'react';
import { ClipboardCheck } from 'lucide-react';
import {
  ACCEPTANCE_CASES_APPROVAL_SETTING,
  ACCEPTANCE_CASES_SETTING,
  CASE_APPROVAL_LABELS,
} from '@shared/utils/acceptanceCaseReview';
import {
  ACCEPTANCE_CASE_APPROVALS,
  acceptanceCaseSettings,
  type AcceptanceCaseProjectSettings,
} from '@shared/utils/acceptanceCases';
import { api } from '../utils/api';

/** Project settings for the acceptance cases agreed before a build. */
export default function AcceptanceCasesSettings({
  project,
  onProjectsChange,
}: {
  project: { id: string } & AcceptanceCaseProjectSettings;
  onProjectsChange?: () => unknown;
}) {
  const { on, approval } = acceptanceCaseSettings(project);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async (patch: AcceptanceCaseProjectSettings) => {
    setSaving(true);
    setError(null);
    try {
      await api.updateProject(project.id, { ...patch });
      await onProjectsChange?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="bg-gray-800/50 border border-gray-700 rounded-xl p-4 space-y-4"
      data-testid="acceptance-cases-settings"
    >
      <label className="flex cursor-pointer items-start gap-3">
        <input
          type="checkbox"
          checked={on}
          disabled={saving}
          onChange={(e) => void save({ acceptanceCases: e.target.checked ? 'on' : 'off' })}
          className="mt-0.5 accent-emerald-500"
        />
        <span className="min-w-0">
          <span className="flex items-center gap-2 text-sm font-semibold text-gray-200">
            <ClipboardCheck size={14} className="text-emerald-400" aria-hidden />
            {ACCEPTANCE_CASES_SETTING.label}
          </span>
          <span className="mt-1 block max-w-2xl text-xs text-gray-500">
            {ACCEPTANCE_CASES_SETTING.hint}
          </span>
        </span>
      </label>
      <label className="block text-xs">
        <span className="text-gray-300">{ACCEPTANCE_CASES_APPROVAL_SETTING.label}</span>
        <select
          value={approval}
          disabled={saving}
          aria-label={ACCEPTANCE_CASES_APPROVAL_SETTING.label}
          onChange={(e) =>
            void save({
              acceptanceCasesApproval: e.target
                .value as AcceptanceCaseProjectSettings['acceptanceCasesApproval'],
            })
          }
          className="my-1 block rounded-lg border border-gray-700 bg-gray-900 px-2 py-1 text-gray-200 disabled:opacity-50"
        >
          {ACCEPTANCE_CASE_APPROVALS.map((value) => (
            <option key={value} value={value}>
              {CASE_APPROVAL_LABELS[value]}
            </option>
          ))}
        </select>
        <span className="block max-w-2xl text-gray-500">
          {ACCEPTANCE_CASES_APPROVAL_SETTING.hint}
        </span>
      </label>
      {error && (
        <p className="text-xs text-red-400" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

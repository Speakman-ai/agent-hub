import { useEffect, useState } from 'react';
import { FlaskConical } from 'lucide-react';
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
import { finalizeQaRefusal, type QaReadinessGap } from '@shared/utils/qaReadiness';
import { api } from '../utils/api';
import FinalizeQaGuidedSetup from './FinalizeQaGuidedSetup';
import FinalizeQaRefusal from './FinalizeQaRefusal';
import FinalizeQaSetupStatus from './FinalizeQaSetupStatus';
import { QaEnvironmentEditor } from './QaEnvironmentsSettings';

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

  const count = saved?.accounts.length ?? 0;
  return (
    <div className="space-y-2" data-testid="finalize-qa-accounts">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <span className="text-xs text-gray-300">
            Test accounts (optional){saved ? `: ${count} saved` : ''}
          </span>
          <p className="text-xs text-gray-500">{FINALIZE_QA_ACCOUNTS_HINT}</p>
        </div>
        {saved !== undefined && (
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setOpen(!open)}
            className="flex-shrink-0 rounded-md border border-gray-700 px-2 py-1 text-xs text-gray-300 hover:bg-gray-800"
          >
            {open ? 'Close' : saved ? 'Edit' : 'Add'}
          </button>
        )}
      </div>
      {error && (
        <p className="text-xs text-red-400" role="alert">
          {error}
        </p>
      )}
      {open && (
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
      )}
    </div>
  );
}

/** Project settings for the QA stage of Finalize. */
export default function FinalizeQaSection({
  projectId,
  settings,
  onProjectsChange,
  onAgentsChange,
  onOpenPage,
  onOpenSession,
}: {
  projectId: string;
  settings: FinalizeQaSettings | null | undefined;
  onProjectsChange?: () => unknown;
  onAgentsChange?: () => void;
  onOpenPage?: (page: FinalizeQaSetupPage) => void;
  onOpenSession?: (session: { sessionId: string; agentId?: string }) => void;
}) {
  const mode = finalizeQaMode(settings);
  const stored = finalizeQaLimitsForm(settings);
  const storedKey = JSON.stringify(stored);
  const [form, setForm] = useState(stored);
  const [saving, setSaving] = useState(false);
  /** The mode the server would not turn on, and why. */
  const [refused, setRefused] = useState<{ mode: FinalizeQaMode; gap: QaReadinessGap } | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);

  useEffect(() => setForm(JSON.parse(storedKey)), [storedKey]);
  useEffect(() => setRefused(null), [projectId, mode]);

  const save = async (patch: FinalizeQaPatch) => {
    setSaving(true);
    setError(null);
    try {
      await api.updateProject(projectId, { finalizeQa: patch });
      await onProjectsChange?.();
      setRefused(null);
    } catch (e) {
      const gap = finalizeQaRefusal(e);
      if (gap && patch.mode) setRefused({ mode: patch.mode, gap });
      else setError(errorText(e));
    } finally {
      setSaving(false);
    }
  };

  const saveLimits = () => {
    const { patch, error: invalid } = finalizeQaLimitsPatch(form, settings);
    if (invalid) return setError(invalid);
    void save(patch);
  };

  return (
    <div
      className="bg-gray-800/50 border border-gray-700 rounded-xl p-4 space-y-4"
      data-testid="finalize-qa-section"
    >
      <div>
        <h4 className="text-sm font-semibold text-gray-200 mb-1 flex items-center gap-2">
          <FlaskConical size={14} className="text-emerald-400" />
          QA before push
        </h4>
        <p className="text-xs text-gray-500 max-w-2xl">{FINALIZE_QA_INTRO}</p>
        <p className="text-xs text-gray-500 max-w-2xl mt-1">{FINALIZE_QA_VS_RUN_QA}</p>
      </div>

      <fieldset disabled={saving} className="m-0 min-w-0 border-0 p-0 space-y-1.5">
        <legend className="sr-only">QA before push</legend>
        {FINALIZE_QA_MODE_OPTIONS.map((option) => (
          <label key={option.value} className="flex cursor-pointer items-start gap-2 text-xs">
            <input
              type="radio"
              name={`finalize-qa-mode-${projectId}`}
              value={option.value}
              checked={mode === option.value}
              onChange={() => void save({ mode: option.value })}
              className="mt-0.5 accent-emerald-500"
            />
            <span className="min-w-0">
              <span className="text-gray-200">{option.label}</span>
              {option.suggested && <span className="text-emerald-400"> (suggested start)</span>}
              <span className="block text-gray-500">{option.hint}</span>
            </span>
          </label>
        ))}
      </fieldset>

      {mode === 'off' && (
        <FinalizeQaGuidedSetup
          projectId={projectId}
          onOpenSession={onOpenSession}
          onProjectsChange={onProjectsChange}
        />
      )}

      {mode === 'required' && (
        <p className="text-xs text-amber-400/80">{FINALIZE_QA_MERGE_QUEUE_NOTE}</p>
      )}

      {error && (
        <p className="text-xs text-red-400" role="alert" data-testid="finalize-qa-error">
          {error}
        </p>
      )}

      {refused && (
        <FinalizeQaRefusal
          projectId={projectId}
          gap={refused.gap}
          busy={saving}
          onTurnOn={(override) =>
            void save({ mode: refused.mode, ...(override ? { overrideReadiness: true } : {}) })
          }
        />
      )}

      {(mode !== 'off' || refused) && (
        <>
          <FinalizeQaSetupStatus
            projectId={projectId}
            onOpenPage={onOpenPage}
            onAgentsChange={onAgentsChange}
          />
          {mode !== 'off' && (
            <div className="space-y-2">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                {FINALIZE_QA_LIMIT_FIELDS.map(({ key, label, hint, range }) => (
                  <label key={key} className="block text-xs">
                    <span className="text-gray-300">{label}</span>
                    <input
                      inputMode="numeric"
                      aria-label={label}
                      value={form[key]}
                      disabled={saving}
                      onChange={(e) => setForm((f) => ({ ...f, [key]: e.target.value }))}
                      className="my-1 block w-24 bg-gray-900 border border-gray-700 rounded-lg px-2 py-1 text-gray-200 disabled:opacity-50"
                    />
                    <span className="text-gray-500">
                      {hint} {range}.
                    </span>
                  </label>
                ))}
              </div>
              <button
                type="button"
                disabled={saving || !finalizeQaLimitsDirty(form, settings)}
                onClick={saveLimits}
                className="px-3 py-1 rounded-lg text-xs bg-emerald-700 hover:bg-emerald-600 text-white disabled:opacity-40"
              >
                Save limits
              </button>
            </div>
          )}
          <FinalizeQaAccounts projectId={projectId} />
        </>
      )}
    </div>
  );
}

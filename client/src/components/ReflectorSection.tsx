import { useEffect, useState } from 'react';
import { api } from '../utils/api';

export const DEFAULT_REFLECTOR_DAILY_CAP = 3;
export const MAX_REFLECTOR_DAILY_CAP = 50;

/**
 * Project toggle for the reflector: after a failed Finalize run, a
 * separate run may propose one skill lesson for review. Off by default, with a
 * per-day cap on reflector runs.
 */
export default function ReflectorSection({ project, showToast, onProjectsChange }: any) {
  const enabled = project.reflector?.enabled === true;
  const savedCap: number = project.reflector?.dailyCap ?? DEFAULT_REFLECTOR_DAILY_CAP;
  const [cap, setCap] = useState(String(savedCap));
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setCap(String(savedCap));
  }, [savedCap]);

  const save = async (patch: { enabled?: boolean; dailyCap?: number }) => {
    setSaving(true);
    try {
      await api.updateProject(project.id, { reflector: patch });
      onProjectsChange?.();
    } catch (err: any) {
      const msg = String(err?.message || err || 'Failed to update');
      if (showToast) showToast(msg, 'error');
      else alert(msg);
    } finally {
      setSaving(false);
    }
  };

  const commitCap = () => {
    const n = Number(cap);
    if (!Number.isInteger(n) || n < 1 || n > MAX_REFLECTOR_DAILY_CAP) {
      setCap(String(savedCap));
      return;
    }
    if (n !== savedCap) void save({ dailyCap: n });
  };

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-3">
        <div className="flex-1 min-w-0">
          <span className="text-sm text-gray-200">Reflect on failed sessions</span>
          <p className="text-xs text-gray-500">
            When Finalize fix rounds make no progress or a review finding keeps coming back, a
            separate run reads the session and may propose one skill lesson. It waits under Pending
            lessons on the Skills page until a person approves it. When QA failures, review
            findings, your corrections in chat, escaped defects or tool errors repeat, it proposes a
            check instead, under Proposed checks. For that it keeps the sentences in which you
            correct an agent for 30 days. Turning this off deletes them. Off by default.
          </p>
        </div>
        <button
          onClick={() => save({ enabled: !enabled })}
          disabled={saving}
          data-testid={`project-reflector-${project.id}`}
          aria-pressed={enabled}
          className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors flex-shrink-0 disabled:opacity-50 ${
            enabled ? 'bg-emerald-600' : 'bg-gray-600'
          }`}
        >
          <span
            className={`inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform ${
              enabled ? 'translate-x-4' : 'translate-x-0.5'
            }`}
          />
        </button>
      </div>
      {enabled && (
        <label className="flex items-center gap-2 text-xs text-gray-400">
          Reflector runs per day
          <input
            type="number"
            min={1}
            max={MAX_REFLECTOR_DAILY_CAP}
            value={cap}
            disabled={saving}
            onChange={(e) => setCap(e.target.value)}
            onBlur={commitCap}
            onKeyDown={(e) => {
              if (e.key === 'Enter') commitCap();
            }}
            data-testid={`project-reflector-cap-${project.id}`}
            className="w-16 rounded-md border border-gray-700 bg-gray-900 px-2 py-0.5 text-xs text-gray-100 focus:border-emerald-500/60 focus:outline-none"
          />
        </label>
      )}
    </div>
  );
}

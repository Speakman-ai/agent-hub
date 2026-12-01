import { useEffect, useState } from 'react';
import {
  DEFAULT_FINDING_CHECK_THRESHOLD,
  MAX_FINDING_CHECK_THRESHOLD,
  MIN_FINDING_CHECK_THRESHOLD,
  normalizeFindingCheckThreshold,
} from '@shared/utils/correctionCheck';
import { api } from '../utils/api';

/**
 * Project setting: how many separate sessions a reviewer finding pattern must
 * come up in before Finalize suggests turning it into a check.
 */
export default function FindingCheckThresholdSection({
  project,
  showToast,
}: {
  project: { id: string };
  showToast?: (msg: string, kind?: string) => void;
}) {
  const [stored, setStored] = useState<number>(DEFAULT_FINDING_CHECK_THRESHOLD);
  const [draft, setDraft] = useState<string>(String(DEFAULT_FINDING_CHECK_THRESHOLD));
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let alive = true;
    api
      .getFindingCheckSettings(project.id)
      .then((res) => {
        if (!alive) return;
        setStored(res.threshold);
        setDraft(String(res.threshold));
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [project.id]);

  const parsed = normalizeFindingCheckThreshold(draft);
  const dirty = parsed != null && parsed !== stored;

  const save = async () => {
    if (parsed == null) return;
    setSaving(true);
    try {
      const res = await api.setFindingCheckThreshold(project.id, parsed);
      setStored(res.threshold);
      setDraft(String(res.threshold));
      showToast?.('Check suggestion threshold saved', 'success');
    } catch (err: any) {
      showToast?.(String(err?.message || 'Failed to save'), 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex items-center justify-between gap-3">
      <div className="flex-1 min-w-0">
        <span className="text-sm text-gray-200">Suggest a check after repeated findings</span>
        <p className="text-xs text-gray-500">
          When the reviewer raises the same kind of finding in this many separate sessions, Finalize
          suggests turning it into a check. Default {DEFAULT_FINDING_CHECK_THRESHOLD}.
        </p>
      </div>
      <input
        type="number"
        min={MIN_FINDING_CHECK_THRESHOLD}
        max={MAX_FINDING_CHECK_THRESHOLD}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        aria-label="Sessions before a check is suggested"
        data-testid={`project-finding-check-threshold-${project.id}`}
        className="w-16 bg-gray-900 border border-gray-700 rounded-lg px-2 py-1 text-sm text-gray-200"
      />
      <button
        onClick={save}
        disabled={saving || !dirty}
        data-testid={`project-finding-check-threshold-save-${project.id}`}
        className="bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white text-xs px-3 py-1.5 rounded-lg"
      >
        Save
      </button>
    </div>
  );
}

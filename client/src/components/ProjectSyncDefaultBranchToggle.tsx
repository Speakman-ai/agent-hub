import { useEffect, useState } from 'react';
import { api, type DefaultBranchSyncResult } from '../utils/api';
import { isLocalBundledDeployment } from '../utils/auth';
import { relativeTime } from '../utils/time';

const REFRESH_MS = 30_000;
const NEEDS_ATTENTION = new Set(['diverged', 'dirty', 'busy', 'error']);

/**
 * Local desktop app only: keep the project folder's default branch
 * fast-forwarded to its remote. Shows the last result and a Sync now button.
 */
export default function ProjectSyncDefaultBranchToggle({
  project,
  onProjectsChange,
  showToast,
}: any) {
  const [saving, setSaving] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [last, setLast] = useState<DefaultBranchSyncResult | null>(null);
  const local = isLocalBundledDeployment() && !!project && project.mode !== 'workflow';
  const enabled = project?.syncDefaultBranch === true;
  const projectId = project?.id as string | undefined;

  // Background syncs run on the server's own schedule, so re-read the last
  // result while the toggle is on.
  useEffect(() => {
    if (!local || !enabled || !projectId) return;
    let cancelled = false;
    const load = () => {
      api
        .getDefaultBranchSync(projectId)
        .then((state) => {
          if (!cancelled) setLast(state.last);
        })
        .catch(() => {});
    };
    load();
    const timer = setInterval(load, REFRESH_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [local, enabled, projectId]);

  if (!local || !project.cwd) return null;

  const syncNow = async () => {
    setSyncing(true);
    try {
      setLast(await api.syncDefaultBranchNow(project.id));
    } catch (err: any) {
      showToast?.(String(err?.message || err || 'Sync failed'), 'error');
    } finally {
      setSyncing(false);
    }
  };

  const toggle = async () => {
    setSaving(true);
    try {
      await api.updateProject(project.id, { syncDefaultBranch: !enabled });
      onProjectsChange?.();
      if (!enabled) await syncNow();
      else setLast(null);
    } catch (err: any) {
      showToast?.(String(err?.message || err || 'Failed to update'), 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex items-center justify-between gap-3">
      <div className="flex-1 min-w-0">
        <span className="text-sm text-gray-200">Keep default branch up to date</span>
        <p className="text-xs text-gray-500">
          Checks the remote every two minutes and fast-forwards this folder&apos;s default branch
          (GitHub or Agent Hub). Local commits and uncommitted changes are never touched.
        </p>
        {enabled && last && (
          <p
            className={`text-xs ${NEEDS_ATTENTION.has(last.status) ? 'text-amber-400/90' : 'text-gray-400'}`}
            data-testid={`project-sync-default-branch-status-${project.id}`}
          >
            {last.message} ({relativeTime(last.checkedAt)})
          </p>
        )}
      </div>
      {enabled && (
        <button
          type="button"
          onClick={syncNow}
          disabled={syncing || saving}
          data-testid={`project-sync-default-branch-now-${project.id}`}
          className="text-xs text-blue-400 hover:text-blue-300 disabled:opacity-50 flex-shrink-0"
        >
          {syncing ? 'Syncing...' : 'Sync now'}
        </button>
      )}
      <button
        type="button"
        onClick={toggle}
        disabled={saving}
        data-testid={`project-sync-default-branch-${project.id}`}
        aria-pressed={enabled}
        aria-label="Keep default branch up to date"
        className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors flex-shrink-0 disabled:opacity-50 ${
          enabled ? 'bg-blue-600' : 'bg-gray-600'
        }`}
      >
        <span
          className={`inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform ${
            enabled ? 'translate-x-4' : 'translate-x-0.5'
          }`}
        />
      </button>
    </div>
  );
}

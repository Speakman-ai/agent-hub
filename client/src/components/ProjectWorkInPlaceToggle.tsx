import { useState } from 'react';
import { api } from '../utils/api';
import { isLocalBundledDeployment } from '../utils/auth';

/**
 * Local desktop app only: lets a project's new sessions edit its folder
 * directly instead of a per-session worktree. The server refuses the field on
 * a hosted Hub, so the control is not rendered there.
 */
export default function ProjectWorkInPlaceToggle({ project, onProjectsChange, showToast }: any) {
  const [saving, setSaving] = useState(false);
  if (!isLocalBundledDeployment() || !project || project.mode === 'workflow') return null;
  const enabled = project.workInPlace === true;

  const toggle = async () => {
    setSaving(true);
    try {
      await api.updateProject(project.id, { workInPlace: !enabled });
      onProjectsChange?.();
    } catch (err: any) {
      showToast?.(String(err?.message || err || 'Failed to update'), 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex items-center justify-between gap-3">
      <div className="flex-1 min-w-0">
        <span className="text-sm text-gray-200">Work directly in the folder</span>
        <p className="text-xs text-gray-500">
          New sessions edit <code>{project.cwd}</code> in place, like opening the folder in an
          editor. No session worktree, branch picker, or Finalize; you run git yourself. Turn off to
          give each session its own worktree.
        </p>
      </div>
      <button
        type="button"
        onClick={toggle}
        disabled={saving}
        data-testid={`project-work-in-place-${project.id}`}
        aria-pressed={enabled}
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

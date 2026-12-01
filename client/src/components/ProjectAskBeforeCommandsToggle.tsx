import { useState } from 'react';
import { api } from '../utils/api';
import { isLocalBundledDeployment } from '../utils/auth';

/**
 * Local desktop app, work-in-place projects only: Claude asks in chat before
 * each command, edit, or read outside the folder instead of running with
 * full access. The server refuses the field on a hosted Hub.
 */
export default function ProjectAskBeforeCommandsToggle({
  project,
  onProjectsChange,
  showToast,
}: any) {
  const [saving, setSaving] = useState(false);
  if (!isLocalBundledDeployment() || !project || project.mode === 'workflow') return null;
  if (project.workInPlace !== true) return null;
  const enabled = project.askBeforeCommands === true;

  const toggle = async () => {
    setSaving(true);
    try {
      await api.updateProject(project.id, { askBeforeCommands: !enabled });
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
        <span className="text-sm text-gray-200">Ask before commands</span>
        <p className="text-xs text-gray-500">
          Off: agents have full access to this folder and your machine. On: Claude asks you in chat
          before it runs a command, edits a file, or reads outside the folder. Unanswered requests
          are denied after 30 minutes.
        </p>
        {enabled && (
          <p
            className="text-xs text-amber-400/90"
            data-testid={`project-ask-before-commands-engines-${project.id}`}
          >
            Not supported for Cursor, Codex, or Gemini: sessions on those engines will not start
            while this is on.
          </p>
        )}
      </div>
      <button
        type="button"
        onClick={toggle}
        disabled={saving}
        data-testid={`project-ask-before-commands-${project.id}`}
        aria-pressed={enabled}
        aria-label="Ask before commands"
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

import { X } from 'lucide-react';
import { useEffect, useRef, type ComponentProps } from 'react';
import ProjectLocalFolderSection from './ProjectLocalFolderSection';
import { workbenchOverlay } from './codeview/workbenchOverlay';

type FolderProject = NonNullable<ComponentProps<typeof ProjectLocalFolderSection>['project']>;

/**
 * Shown instead of starting a Local session when the desktop project lives on
 * a Hub and has no folder on this computer. The session starts only after the
 * person links an existing checkout or clones the project (`onLinked`). A
 * link that finishes after the dialog closed (Cancel during a clone) only
 * links the folder (`onFolderLinked`); it never starts the session.
 */
export default function LocalFolderRequiredDialog({
  project,
  onLinked,
  onFolderLinked,
  onClose,
  showToast,
  electronAPI,
}: {
  project: FolderProject;
  onLinked: () => void;
  /** Every completed link, including one that finishes after the dialog closed. */
  onFolderLinked?: () => void;
  onClose: () => void;
  showToast?: (message: string, type?: string) => void;
  electronAPI?: Window['electronAPI'];
}) {
  const name = project.name || project.id;
  const open = useRef(true);
  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
    };
  }, []);
  const close = () => {
    open.current = false;
    onClose();
  };
  const linked = () => {
    onFolderLinked?.();
    if (!open.current) return;
    open.current = false;
    onLinked();
  };
  return (
    <div
      {...workbenchOverlay}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Link a folder"
        data-testid="local-folder-required-dialog"
        className="flex w-full max-w-lg flex-col gap-3 rounded-lg border border-gray-700 bg-gray-900 p-4 shadow-xl"
      >
        <div className="flex items-center">
          <h2 className="text-base font-semibold text-gray-100">No folder linked</h2>
          <button
            type="button"
            aria-label="Close"
            onClick={close}
            className="ml-auto text-gray-500 hover:text-gray-300"
          >
            <X size={16} />
          </button>
        </div>
        <p className="text-sm text-gray-300">
          {name} has no folder on this computer, so a Local session has nowhere to work. Link an
          existing checkout or clone the project into a folder, and the session starts once
          it&apos;s linked.
        </p>
        <ProjectLocalFolderSection
          project={project}
          onProjectsChange={linked}
          showToast={showToast}
          electronAPI={electronAPI}
          hideIntro
        />
        <div className="flex justify-end">
          <button
            type="button"
            onClick={close}
            className="rounded-md border border-gray-700 px-3 py-1 text-xs text-gray-300 hover:bg-gray-800"
            data-testid="local-folder-required-cancel"
          >
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}

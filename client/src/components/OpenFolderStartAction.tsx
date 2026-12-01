import { FolderOpen } from 'lucide-react';
import { isOpenFolderAvailable } from '../utils/openFolderProject';

/**
 * Open Folder on the start screen. Renders only in the desktop app on a
 * local server, where a folder picker exists.
 */
export default function OpenFolderStartAction({
  onOpenFolder,
  available = isOpenFolderAvailable(),
}: {
  onOpenFolder: () => void;
  available?: boolean;
}) {
  if (!available) return null;
  return (
    <button
      type="button"
      onClick={onOpenFolder}
      data-testid="start-open-folder"
      className="mt-4 inline-flex items-center gap-2 rounded-lg border border-gray-700 px-4 py-2 text-sm font-medium text-gray-200 transition-colors hover:bg-gray-800"
    >
      <FolderOpen size={16} />
      Open Folder
    </button>
  );
}

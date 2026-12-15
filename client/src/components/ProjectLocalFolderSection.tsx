import { useRef, useState } from 'react';
import { FolderOpen, GitBranch, Loader2 } from 'lucide-react';
import { api, type ProjectRemoteLinkWire } from '../utils/api';
import { isLocalBundledDeployment } from '../utils/auth';

interface PendingRemote {
  folder: string;
  name: string;
  url: string;
  message: string;
}

interface FolderProject {
  id: string;
  name?: string;
  cwd?: string;
  mode?: string;
  remoteLink?: ProjectRemoteLinkWire | null;
}

/** Shown for projects whose data lives on a Hub (gateway links) in the desktop app. */
export function showsLocalFolderSection(project: FolderProject | null | undefined): boolean {
  return (
    isLocalBundledDeployment() &&
    !!project &&
    project.mode !== 'workflow' &&
    !!project.remoteLink?.gateway
  );
}

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

const BUTTON =
  'inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs disabled:opacity-50 disabled:cursor-not-allowed';
const PRIMARY = `${BUTTON} bg-blue-600 text-white hover:bg-blue-500`;
const SECONDARY = `${BUTTON} border border-gray-700 text-gray-300 hover:bg-gray-800`;

/**
 * Desktop app, Hub projects: the folder on this computer where Local sessions
 * work. A Hub project needs none to browse its board, wiki and sessions; link
 * one (an existing checkout, or a fresh clone) to work on it here.
 */
export default function ProjectLocalFolderSection(props: {
  project: FolderProject | null;
  onProjectsChange?: () => void;
  showToast?: (message: string, type?: string) => void;
  electronAPI?: Window['electronAPI'];
  /** Leave out the heading and explanation (the caller says why a folder is needed). */
  hideIntro?: boolean;
}) {
  // Remount per project so a request for the previous one cannot land here.
  return <LocalFolderControls key={props.project?.id} {...props} />;
}

function LocalFolderControls({
  project,
  onProjectsChange,
  showToast,
  electronAPI,
  hideIntro = false,
}: {
  project: FolderProject | null;
  onProjectsChange?: () => void;
  showToast?: (message: string, type?: string) => void;
  electronAPI?: Window['electronAPI'];
  hideIntro?: boolean;
}) {
  const electron = electronAPI ?? (typeof window === 'undefined' ? undefined : window.electronAPI);
  const [busy, setBusy] = useState<'pick' | 'clone' | 'link' | 'detach' | null>(null);
  const busyRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [pendingRemote, setPendingRemote] = useState<PendingRemote | null>(null);

  if (!project || !showsLocalFolderSection(project)) return null;
  const link = project.remoteLink!;
  const folder = project.cwd || '';

  async function run(kind: 'pick' | 'clone' | 'link' | 'detach', fn: () => Promise<void>) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(kind);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(errorMessage(err, 'Something went wrong'));
    } finally {
      busyRef.current = false;
      setBusy(null);
    }
  }

  async function attach(path: string, gitRemoteName?: string) {
    try {
      await api.createLinkedProject({
        hubId: link.hubId,
        remoteProjectId: link.projectId,
        folder: path,
        ...(gitRemoteName ? { gitRemote: { action: 'add' as const, name: gitRemoteName } } : {}),
      });
      setPendingRemote(null);
      onProjectsChange?.();
      showToast?.(`${project!.name || project!.id} now uses ${path}`, 'success');
    } catch (err) {
      const e = err as Error & { code?: string; body?: any };
      const check = e.body?.check;
      if (e.code === 'git_remote_missing' && check?.suggestedRemoteName) {
        setPendingRemote({
          folder: path,
          name: check.suggestedRemoteName,
          url: check.github?.urls?.[check.github.transport] ?? check.expectedUrl,
          message: check.message || e.message,
        });
        return;
      }
      throw err;
    }
  }

  const pick = () =>
    run('pick', async () => {
      const dir = await electron?.selectDirectory?.();
      if (typeof dir !== 'string' || !dir.trim()) return;
      await attach(dir);
    });

  const clone = () =>
    run('clone', async () => {
      if (!electron?.cloneHubProject) {
        setError('Cloning needs the Agent Hub desktop app.');
        return;
      }
      const cloned = await electron.cloneHubProject({
        hubId: link.hubId,
        remoteProjectId: link.projectId,
        projectName: project!.name || link.projectName,
      });
      if (!cloned.ok) {
        if (!cloned.cancelled) setError(cloned.error);
        return;
      }
      await attach(cloned.path);
    });

  const detach = () => {
    if (
      !window.confirm(
        `Stop using ${folder} for ${project!.name || project!.id}? The folder and its files stay as they are, and the project keeps its Hub board, wiki and sessions.`,
      )
    )
      return;
    void run('detach', async () => {
      await api.detachProjectFolder(project!.id);
      onProjectsChange?.();
    });
  };

  return (
    <div className="space-y-2" data-testid={`project-local-folder-${project.id}`}>
      {!hideIntro && (
        <div>
          <span className="text-sm text-gray-200">Folder on this computer</span>
          <p className="text-xs text-gray-500">
            The board, wiki and sessions of this project live on the Hub. Link an existing checkout
            or clone the project to run Local sessions here.
          </p>
        </div>
      )}

      {folder ? (
        <div className="flex items-center justify-between gap-3 rounded-md border border-gray-800 bg-gray-900/40 px-3 py-2">
          <code
            className="min-w-0 truncate text-xs text-gray-300"
            data-testid="project-local-folder-path"
          >
            {folder}
          </code>
          <button
            type="button"
            onClick={detach}
            disabled={busy !== null}
            className={SECONDARY}
            data-testid="project-local-folder-detach"
          >
            {busy === 'detach' && <Loader2 size={12} className="animate-spin" />}
            Remove folder
          </button>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs text-gray-400" data-testid="project-local-folder-none">
            No folder linked.
          </span>
          <button
            type="button"
            onClick={() => void pick()}
            disabled={busy !== null || !electron?.selectDirectory}
            className={SECONDARY}
            data-testid="project-local-folder-pick"
          >
            {busy === 'pick' ? (
              <Loader2 size={12} className="animate-spin" />
            ) : (
              <FolderOpen size={12} />
            )}
            Use an existing checkout
          </button>
          <button
            type="button"
            onClick={() => void clone()}
            disabled={busy !== null || !electron?.cloneHubProject}
            className={SECONDARY}
            data-testid="project-local-folder-clone"
          >
            {busy === 'clone' ? (
              <Loader2 size={12} className="animate-spin" />
            ) : (
              <GitBranch size={12} />
            )}
            Clone into a folder
          </button>
        </div>
      )}

      {pendingRemote && (
        <div
          className="space-y-2 rounded-md border border-amber-800 bg-amber-950/30 p-3 text-xs text-amber-200"
          data-testid="project-local-folder-remote-missing"
        >
          <p>{pendingRemote.message}</p>
          <p>
            Add a git remote named &quot;{pendingRemote.name}&quot; for {pendingRemote.url}? No
            other git settings change, and your key is never written to the git config.
          </p>
          <div className="flex gap-2">
            <button
              type="button"
              disabled={busy !== null}
              onClick={() =>
                void run('link', () => attach(pendingRemote.folder, pendingRemote.name))
              }
              className={PRIMARY}
              data-testid="project-local-folder-add-remote"
            >
              {busy === 'link' && <Loader2 size={12} className="animate-spin" />}
              Add remote and link
            </button>
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => setPendingRemote(null)}
              className={SECONDARY}
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {error && (
        <p role="alert" className="text-xs text-red-400" data-testid="project-local-folder-error">
          {error}
        </p>
      )}
    </div>
  );
}

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowLeft, Check, Cloud, FolderOpen, GitBranch, Loader2, Plus, X } from 'lucide-react';
import { api, type RemoteHubReuseCandidateWire, type RemoteHubWire } from '../utils/api';
import {
  findSavedSignIn,
  isUsableSignIn,
  markAddedProjects,
  normalizeHubUrl,
  sameHubUrl,
  signedInAs,
  type HubProjectChoice,
} from '../utils/addProjectFromHub';
import { workbenchOverlay } from './codeview/workbenchOverlay';

type Step = 'choose' | 'hub' | 'project' | 'folder';
type FolderChoice = 'none' | 'existing' | 'clone';

interface LocalProjectLike {
  id: string;
  name?: string;
  remoteLink?: { hubId?: string; hubUrl?: string; projectId?: string } | null;
}

interface PendingRemote {
  name: string;
  url: string;
  message: string;
}

export interface AddProjectDialogProps {
  onClose: () => void;
  /** Called with the local project id once a project from a Hub is added. */
  onAdded: (projectId: string) => void;
  /** The local Open Folder flow. Absent hides that choice. */
  onOpenFolder?: () => void;
  /** Start the guided new project flow. Absent hides that choice. */
  onNewProject?: () => void;
  /** Import an existing repository on this Hub (the web app). Absent hides that choice. */
  onImportProject?: () => void;
  /** Projects already in this app, to mark Hub projects that were added before. */
  projects: LocalProjectLike[];
  /** From a Hub needs the desktop app (saved sign-ins, folder picker, clone). */
  fromHubAvailable: boolean;
  /**
   * Open on the From a Hub step with this Hub URL filled in (the picker's
   * "Add from this Hub"). With a working saved sign-in the project list loads
   * straight away.
   */
  initialHubUrl?: string;
  /** Overrides for tests. */
  electronAPI?: Window['electronAPI'];
}

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

const BUTTON =
  'inline-flex items-center gap-1 rounded-md px-3 py-1.5 text-sm disabled:opacity-50 disabled:cursor-not-allowed';
const PRIMARY = `${BUTTON} bg-blue-600 text-white hover:bg-blue-500`;
const SECONDARY = `${BUTTON} border border-gray-700 text-gray-300 hover:bg-gray-800`;
const INPUT =
  'mt-1 w-full rounded-md border border-gray-700 bg-gray-950 px-2 py-1.5 text-sm text-gray-200';

/**
 * Add project: open a folder on this computer, or add a project from a Hub
 * (sign in once per server, pick the project, optionally give it a folder).
 */
export default function AddProjectDialog({
  onClose,
  onAdded,
  onOpenFolder,
  onNewProject,
  onImportProject,
  projects,
  fromHubAvailable,
  initialHubUrl,
  electronAPI,
}: AddProjectDialogProps) {
  const electron = electronAPI ?? (typeof window === 'undefined' ? undefined : window.electronAPI);
  const startOnHub = fromHubAvailable && !!initialHubUrl;
  const [step, setStep] = useState<Step>(startOnHub ? 'hub' : 'choose');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [savedHubs, setSavedHubs] = useState<RemoteHubWire[]>([]);
  const [candidates, setCandidates] = useState<RemoteHubReuseCandidateWire[]>([]);
  const [hubUrl, setHubUrl] = useState(startOnHub ? initialHubUrl : '');
  const [apiKey, setApiKey] = useState('');
  const [useApiKey, setUseApiKey] = useState(false);
  const [needsSignIn, setNeedsSignIn] = useState(false);
  const [hub, setHub] = useState<RemoteHubWire | null>(null);

  const [hubProjects, setHubProjects] = useState<HubProjectChoice[] | null>(null);
  const [picked, setPicked] = useState<HubProjectChoice | null>(null);

  const [folderChoice, setFolderChoice] = useState<FolderChoice>('none');
  const [folder, setFolder] = useState<string | null>(null);
  const [pendingRemote, setPendingRemote] = useState<PendingRemote | null>(null);

  useEffect(() => {
    if (!fromHubAvailable) return;
    let cancelled = false;
    api
      .listRemoteHubs()
      .then((data) => {
        if (cancelled) return;
        setSavedHubs(data.hubs);
        setCandidates(data.reuseCandidates);
        if (startOnHub) setAutoContinue(true);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [fromHubAvailable, startOnHub]);

  // Every async step (sign-in, project list, folder picker, clone, add) runs
  // as one operation. Starting another, going Back, changing the Hub URL, the
  // project or the folder choice, and closing all end the current one; a
  // continuation of an ended operation changes nothing.
  const opRef = useRef(0);
  useEffect(
    () => () => {
      opRef.current++;
    },
    [],
  );
  /** Start an operation; the returned check is true once it was superseded. */
  function begin(kind: string): () => boolean {
    const op = ++opRef.current;
    setBusy(kind);
    setError(null);
    return () => opRef.current !== op;
  }
  function end(stale: () => boolean) {
    if (!stale()) setBusy(null);
  }
  function invalidate() {
    opRef.current++;
    setBusy(null);
  }
  function close() {
    opRef.current++;
    onClose();
  }

  const savedForUrl = findSavedSignIn(savedHubs, hubUrl);
  // Once the saved sign-ins arrive, an opened-for-a-Hub dialog moves on by
  // itself, as if the person had pressed Continue.
  const [autoContinue, setAutoContinue] = useState(false);
  useEffect(() => {
    if (!autoContinue) return;
    setAutoContinue(false);
    if (step === 'hub' && busy === null) continueWithHub();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoContinue]);
  const reuseCandidate = candidates.find((c) => sameHubUrl(c.url, hubUrl)) ?? null;

  /** The Hub and its project list are set together, from the same answer. */
  async function showProjects(target: RemoteHubWire, stale: () => boolean) {
    const res = await api.listRemoteHubProjects(target.id);
    if (stale()) return;
    setHub(target);
    setHubProjects(markAddedProjects(res.projects, projects, target));
    setPicked(null);
    setStep('project');
  }

  /**
   * The Hub rejected the saved key: the cached sign-in is stale. Mark it
   * signed out here (the server already did) and ask for a new sign-in to
   * that Hub. True when `err` was that rejection.
   */
  function handleSignedOut(err: unknown, target: RemoteHubWire): boolean {
    if ((err as { code?: string })?.code !== 'signed_out') return false;
    setSavedHubs((prev) =>
      prev.map((h) => (h.id === target.id ? { ...h, status: 'signed_out' as const } : h)),
    );
    setHub(null);
    setHubProjects(null);
    setPicked(null);
    setPendingRemote(null);
    setHubUrl(target.url);
    setNeedsSignIn(true);
    setStep('hub');
    setError(`The saved sign-in for ${target.url} no longer works. Sign in again.`);
    return true;
  }

  async function loadProjects(target: RemoteHubWire) {
    const stale = begin('projects');
    try {
      await showProjects(target, stale);
    } catch (err) {
      if (stale() || handleSignedOut(err, target)) return;
      setError(errorMessage(err, 'Could not list the Hub projects'));
    } finally {
      end(stale);
    }
  }

  function continueWithHub(e?: FormEvent) {
    e?.preventDefault();
    setError(null);
    if (!normalizeHubUrl(hubUrl)) {
      setError('Enter the Hub URL, for example https://hub.example.com');
      return;
    }
    if (isUsableSignIn(savedForUrl)) {
      void loadProjects(savedForUrl);
      return;
    }
    setNeedsSignIn(true);
  }

  async function signIn(body: Parameters<typeof api.addRemoteHub>[0]) {
    const stale = begin('sign-in');
    try {
      const res = await api.addRemoteHub(body);
      // The sign-in is saved on this computer either way, so keep it listed.
      // It replaces any earlier one for the same Hub, as on the server.
      setSavedHubs((prev) => [
        ...prev.filter((h) => h.id !== res.hub.id && !sameHubUrl(h.url, res.hub.url)),
        res.hub,
      ]);
      if (stale()) return;
      setApiKey('');
      setNeedsSignIn(false);
      await showProjects(res.hub, stale);
    } catch (err) {
      if (stale()) return;
      const code = (err as { code?: string })?.code;
      // Closing the Hub's sign-in window is the person's own choice.
      if (code === 'cancelled') return;
      const rejected = code === 'signed_out';
      if (rejected) setNeedsSignIn(true);
      setError(
        rejected
          ? body.source === 'manual'
            ? 'The Hub rejected this sign-in. Check the key and try again.'
            : 'The Hub rejected this sign-in. Try again.'
          : errorMessage(err, 'Could not sign in to the Hub'),
      );
    } finally {
      end(stale);
    }
  }

  async function pickExistingFolder() {
    const stale = begin('pick');
    try {
      const dir = await electron?.selectDirectory?.();
      if (stale()) return;
      if (typeof dir === 'string' && dir.trim()) {
        setFolder(dir);
        setPendingRemote(null);
      }
    } finally {
      end(stale);
    }
  }

  async function add(gitRemoteName?: string) {
    if (!hub || !picked) return;
    const target = { hub, picked };
    const stale = begin('add');
    try {
      let folderPath: string | null = null;
      if (folderChoice === 'existing') {
        if (!folder) {
          setError('Choose the folder that has the checkout.');
          return;
        }
        folderPath = folder;
      } else if (folderChoice === 'clone') {
        if (folder) {
          folderPath = folder;
        } else {
          if (!electron?.cloneHubProject) {
            setError('Cloning needs the Agent Hub desktop app.');
            return;
          }
          const cloned = await electron.cloneHubProject({
            hubId: target.hub.id,
            remoteProjectId: target.picked.id,
            projectName: target.picked.name,
          });
          if (stale()) return;
          if (!cloned.ok) {
            if (!cloned.cancelled) setError(cloned.error);
            return;
          }
          // Kept so a failed add can be retried without cloning again.
          setFolder(cloned.path);
          folderPath = cloned.path;
        }
      }
      const res = await api.createLinkedProject({
        hubId: target.hub.id,
        remoteProjectId: target.picked.id,
        folder: folderPath,
        ...(gitRemoteName ? { gitRemote: { action: 'add' as const, name: gitRemoteName } } : {}),
      });
      // The project exists now, so the app learns of it even if the dialog moved on.
      onAdded(res.project.id);
      if (stale()) return;
      close();
    } catch (err) {
      if (stale()) return;
      const e = err as Error & { code?: string; body?: any };
      const check = e.body?.check;
      if (e.code === 'git_remote_missing' && check?.suggestedRemoteName) {
        setPendingRemote({
          name: check.suggestedRemoteName,
          url: check.expectedUrl,
          message: check.message || e.message,
        });
        return;
      }
      if (handleSignedOut(err, target.hub)) return;
      setError(errorMessage(err, 'Could not add the project'));
    } finally {
      end(stale);
    }
  }

  function back() {
    invalidate();
    setError(null);
    setPendingRemote(null);
    if (step === 'folder') setStep('project');
    else if (step === 'project') setStep('hub');
    else if (step === 'hub') {
      setNeedsSignIn(false);
      setStep('choose');
    }
  }

  const title =
    step === 'choose'
      ? 'Add project'
      : step === 'hub'
        ? 'Add a project from a Hub'
        : step === 'project'
          ? 'Pick a project'
          : `Add ${picked?.name ?? 'project'}`;

  return (
    <div
      {...workbenchOverlay}
      className="fixed inset-0 z-[120] flex items-center justify-center bg-black/60 p-4"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      data-testid="add-project-dialog"
    >
      <div className="w-full max-w-lg space-y-4 rounded-lg border border-gray-800 bg-gray-900 p-5 text-gray-200 shadow-xl">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            {step !== 'choose' && (
              <button
                type="button"
                onClick={back}
                disabled={busy !== null}
                aria-label="Back"
                className="rounded p-1 text-gray-400 hover:bg-gray-800 disabled:opacity-50"
              >
                <ArrowLeft size={16} />
              </button>
            )}
            <h2 className="text-base font-semibold">{title}</h2>
          </div>
          <button
            type="button"
            onClick={close}
            aria-label="Close"
            className="rounded p-1 text-gray-400 hover:bg-gray-800"
          >
            <X size={16} />
          </button>
        </div>

        {step === 'choose' && (
          <div className="grid gap-3">
            {onNewProject && (
              <button
                type="button"
                data-testid="add-project-new"
                onClick={() => {
                  onClose();
                  onNewProject();
                }}
                className="flex items-start gap-3 rounded-lg border border-gray-800 p-3 text-left hover:bg-gray-800/60"
              >
                <Plus size={18} className="mt-0.5 shrink-0 text-gray-400" />
                <span>
                  <span className="block text-sm font-medium">New project</span>
                  <span className="block text-xs text-gray-500">
                    Start a project from scratch with a guided setup.
                  </span>
                </span>
              </button>
            )}
            {onImportProject && (
              <button
                type="button"
                data-testid="add-project-import"
                onClick={() => {
                  onClose();
                  onImportProject();
                }}
                className="flex items-start gap-3 rounded-lg border border-gray-800 p-3 text-left hover:bg-gray-800/60"
              >
                <GitBranch size={18} className="mt-0.5 shrink-0 text-gray-400" />
                <span>
                  <span className="block text-sm font-medium">Import existing project</span>
                  <span className="block text-xs text-gray-500">
                    Bring in a repository you already have.
                  </span>
                </span>
              </button>
            )}
            {onOpenFolder && (
              <button
                type="button"
                data-testid="add-project-open-folder"
                onClick={() => {
                  onClose();
                  onOpenFolder();
                }}
                className="flex items-start gap-3 rounded-lg border border-gray-800 p-3 text-left hover:bg-gray-800/60"
              >
                <FolderOpen size={18} className="mt-0.5 shrink-0 text-gray-400" />
                <span>
                  <span className="block text-sm font-medium">Open a folder</span>
                  <span className="block text-xs text-gray-500">
                    A project on this computer only. Its board, wiki and sessions stay here.
                  </span>
                </span>
              </button>
            )}
            {fromHubAvailable && (
              <button
                type="button"
                data-testid="add-project-from-hub"
                onClick={() => setStep('hub')}
                className="flex items-start gap-3 rounded-lg border border-gray-800 p-3 text-left hover:bg-gray-800/60"
              >
                <Cloud size={18} className="mt-0.5 shrink-0 text-gray-400" />
                <span>
                  <span className="block text-sm font-medium">From a Hub</span>
                  <span className="block text-xs text-gray-500">
                    A project on an Agent Hub server. Its data stays on the Hub, and Local sessions
                    run on this computer.
                  </span>
                </span>
              </button>
            )}
          </div>
        )}

        {step === 'hub' && (
          <form className="space-y-3" onSubmit={continueWithHub}>
            <label className="block text-xs text-gray-400">
              Hub URL
              <input
                type="text"
                inputMode="url"
                autoComplete="url"
                value={hubUrl}
                list="add-project-saved-hubs"
                onChange={(e) => {
                  invalidate();
                  setHubUrl(e.target.value);
                  setNeedsSignIn(false);
                  setError(null);
                }}
                placeholder="https://hub.example.com"
                className={INPUT}
                data-testid="add-project-hub-url"
              />
              <datalist id="add-project-saved-hubs">
                {savedHubs.map((h) => (
                  <option key={h.id} value={h.url} />
                ))}
              </datalist>
            </label>
            {isUsableSignIn(savedForUrl) && (
              <p className="text-sm text-emerald-300" data-testid="add-project-signed-in">
                Already signed in as {signedInAs(savedForUrl)}.
              </p>
            )}
            {savedForUrl?.status === 'signed_out' && (
              <p className="text-sm text-amber-300">
                This app is signed out of {savedForUrl.url}. Sign in again below.
              </p>
            )}
            {needsSignIn && (
              <div className="space-y-3 rounded-lg border border-gray-800 p-3">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() =>
                      void signIn({
                        source: 'login',
                        url: normalizeHubUrl(hubUrl) ?? hubUrl.trim(),
                      })
                    }
                    className={PRIMARY}
                    data-testid="add-project-sign-in-hub"
                  >
                    {busy === 'sign-in' && <Loader2 size={14} className="animate-spin" />}
                    Sign in
                  </button>
                  {reuseCandidate && (
                    <button
                      type="button"
                      disabled={busy !== null}
                      onClick={() => void signIn({ source: 'reuse', url: reuseCandidate.url })}
                      className={SECONDARY}
                    >
                      Use my existing sign-in
                    </button>
                  )}
                </div>
                <p className="text-xs text-gray-500">
                  {busy === 'sign-in'
                    ? "Finish signing in in the Hub's window."
                    : "Opens the Hub's sign-in page. This computer keeps a key for the Hub in its keychain, shared by every project from it."}
                </p>
                {!useApiKey ? (
                  <button
                    type="button"
                    onClick={() => setUseApiKey(true)}
                    className="text-xs text-blue-300 hover:underline"
                    data-testid="add-project-use-api-key"
                  >
                    Use an API key instead
                  </button>
                ) : (
                  <>
                    <label className="block text-xs text-gray-400">
                      Personal API key
                      <input
                        type="password"
                        autoComplete="off"
                        value={apiKey}
                        onChange={(e) => setApiKey(e.target.value)}
                        placeholder="ahub_..."
                        className={`${INPUT} font-mono`}
                        data-testid="add-project-api-key"
                      />
                      <span className="mt-1 block text-gray-500">
                        Create one on the Hub under Settings, Account, API keys.
                      </span>
                    </label>
                    <button
                      type="button"
                      disabled={busy !== null || !apiKey.trim()}
                      onClick={() =>
                        void signIn({
                          source: 'manual',
                          url: normalizeHubUrl(hubUrl) ?? hubUrl.trim(),
                          apiKey: apiKey.trim(),
                        })
                      }
                      className={SECONDARY}
                      data-testid="add-project-sign-in"
                    >
                      Sign in with key
                    </button>
                  </>
                )}
              </div>
            )}
            {!needsSignIn && (
              <button
                type="submit"
                disabled={busy !== null || !hubUrl.trim()}
                className={PRIMARY}
                data-testid="add-project-hub-continue"
              >
                {busy === 'projects' && <Loader2 size={14} className="animate-spin" />}
                Continue
              </button>
            )}
          </form>
        )}

        {step === 'project' && hub && (
          <div className="space-y-3">
            <p className="text-xs text-gray-500">
              Projects you can see on {hub.url}, signed in as {signedInAs(hub)}.
            </p>
            {hubProjects && hubProjects.length === 0 && (
              <p className="text-sm text-gray-400">No projects on this Hub that you can see.</p>
            )}
            <ul className="max-h-72 divide-y divide-gray-800 overflow-auto rounded-lg border border-gray-800">
              {(hubProjects ?? []).map((p) => (
                <li key={p.id}>
                  <button
                    type="button"
                    disabled={!!p.localProjectId || busy !== null}
                    onClick={() => {
                      invalidate();
                      setPicked(p);
                      setFolderChoice('none');
                      setFolder(null);
                      setPendingRemote(null);
                      setStep('folder');
                    }}
                    className="flex w-full items-center justify-between gap-3 px-3 py-2 text-left text-sm hover:bg-gray-800/60 disabled:cursor-default disabled:opacity-60 disabled:hover:bg-transparent"
                    data-testid={`add-project-hub-project-${p.id}`}
                  >
                    <span className="truncate">{p.name}</span>
                    {p.localProjectId && (
                      <span className="inline-flex shrink-0 items-center gap-1 text-xs text-gray-400">
                        <Check size={12} /> Added
                      </span>
                    )}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}

        {step === 'folder' && hub && picked && (
          <div className="space-y-3">
            <fieldset className="space-y-2 text-sm">
              <legend className="mb-1 text-xs text-gray-400">Folder on this computer</legend>
              {(
                [
                  ['none', 'No folder', 'Local sessions clone their own checkout on first use.'],
                  [
                    'existing',
                    'Use an existing checkout',
                    'A folder whose git remote is this project.',
                  ],
                  [
                    'clone',
                    'Clone into a folder',
                    'You choose where; the project folder goes inside.',
                  ],
                ] as Array<[FolderChoice, string, string]>
              ).map(([value, label, hint]) => (
                <label key={value} className="flex items-start gap-2">
                  <input
                    type="radio"
                    name="add-project-folder"
                    value={value}
                    checked={folderChoice === value}
                    disabled={busy !== null}
                    onChange={() => {
                      invalidate();
                      setFolderChoice(value);
                      setFolder(null);
                      setPendingRemote(null);
                      setError(null);
                    }}
                    className="mt-1"
                  />
                  <span>
                    <span className="block">{label}</span>
                    <span className="block text-xs text-gray-500">{hint}</span>
                  </span>
                </label>
              ))}
            </fieldset>
            {folderChoice === 'existing' && (
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void pickExistingFolder()}
                  disabled={busy !== null}
                  className={SECONDARY}
                >
                  <FolderOpen size={14} /> Choose folder
                </button>
                <span className="truncate text-xs text-gray-400">{folder ?? 'None chosen'}</span>
              </div>
            )}
            {folderChoice === 'clone' && folder && (
              <p className="truncate text-xs text-gray-400">Cloned into {folder}</p>
            )}
            {pendingRemote && (
              <div
                className="space-y-2 rounded-lg border border-amber-800 bg-amber-950/30 p-3 text-sm text-amber-200"
                data-testid="add-project-remote-missing"
              >
                <p>{pendingRemote.message}</p>
                <p className="text-xs">
                  Add a git remote named &quot;{pendingRemote.name}&quot; for {pendingRemote.url}?
                  No other git settings change, and your key is never written to the git config.
                </p>
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => void add(pendingRemote.name)}
                  className={PRIMARY}
                >
                  Add remote and project
                </button>
              </div>
            )}
            {!pendingRemote && (
              <button
                type="button"
                disabled={busy !== null || (folderChoice === 'existing' && !folder)}
                onClick={() => void add()}
                className={PRIMARY}
                data-testid="add-project-submit"
              >
                {busy === 'add' && <Loader2 size={14} className="animate-spin" />}
                {folderChoice === 'clone' && !folder ? 'Clone and add project' : 'Add project'}
              </button>
            )}
          </div>
        )}

        {error && (
          <div role="alert" className="text-sm text-red-300">
            {error}
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * Which choices the Add project dialog offers. Both apps create a new project
 * through the guided flow. The desktop app also opens a folder or adds a
 * project from a Hub; the web app also imports a repository on its own Hub.
 */
export function addProjectDialogChoices(opts: {
  desktop: boolean;
  openFolder: () => void;
  newProject: () => void;
  importProject: () => void;
}): Pick<
  AddProjectDialogProps,
  'fromHubAvailable' | 'onOpenFolder' | 'onNewProject' | 'onImportProject'
> {
  if (opts.desktop) {
    return {
      fromHubAvailable: true,
      onOpenFolder: opts.openFolder,
      onNewProject: opts.newProject,
    };
  }
  return {
    fromHubAvailable: false,
    onNewProject: opts.newProject,
    onImportProject: opts.importProject,
  };
}

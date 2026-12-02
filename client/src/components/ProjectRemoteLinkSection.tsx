import { useCallback, useEffect, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import {
  api,
  type GitTransportWire,
  type ProjectLinkCheckWire,
  type ProjectRemoteLinkWire,
  type RemoteHubWire,
} from '../utils/api';
import { isLocalBundledDeployment } from '../utils/auth';

export const OPEN_VIEW_EVENT = 'agenthub:open-view';

export function hubHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** `GitHub: owner/repo` for a GitHub-linked project, else null. */
export function githubLinkLabel(link: ProjectRemoteLinkWire | null | undefined): string | null {
  return link?.source === 'github' && link.githubRepo ? `GitHub: ${link.githubRepo}` : null;
}

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

/**
 * Local desktop app, work-in-place projects only: link the folder to a project
 * on a signed-in remote Hub. Linking needs a git remote pointing at the remote
 * project's repo (Hub-hosted or on GitHub); when there is none it can be added
 * here.
 */
export default function ProjectRemoteLinkSection({ project, onProjectsChange, showToast }: any) {
  const eligible =
    isLocalBundledDeployment() &&
    !!project &&
    project.mode !== 'workflow' &&
    project.workInPlace === true;
  const link: ProjectRemoteLinkWire | null = project?.remoteLink ?? null;

  const [hubs, setHubs] = useState<RemoteHubWire[] | null>(null);
  const [available, setAvailable] = useState(false);
  const [hubId, setHubId] = useState('');
  const [remoteProjects, setRemoteProjects] = useState<{ id: string; name: string }[] | null>(null);
  const [remoteProjectId, setRemoteProjectId] = useState('');
  const [check, setCheck] = useState<ProjectLinkCheckWire | null>(null);
  const [remoteName, setRemoteName] = useState('');
  const [repointName, setRepointName] = useState('');
  const [transport, setTransport] = useState<GitTransportWire>('https');
  const [checking, setChecking] = useState(false);
  // A link or unlink request in flight. Kept apart from `checking` so a check
  // never ends a mutation's lock; the ref blocks a second submit before the
  // state update renders.
  const [mutating, setMutating] = useState<'link' | 'unlink' | null>(null);
  const mutatingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  // Bumped on every Hub or project change; a check answering for an older
  // selection is dropped so it cannot replace the current one.
  const checkSeq = useRef(0);

  useEffect(() => {
    if (!eligible) return;
    let cancelled = false;
    api
      .listRemoteHubs()
      .then((res) => {
        if (cancelled) return;
        setAvailable(res.available);
        setHubs(res.hubs);
        const first = res.hubs.find((h) => h.status === 'ok') ?? res.hubs[0];
        if (first) setHubId((prev) => prev || first.id);
      })
      .catch(() => {
        if (!cancelled) setAvailable(false);
      });
    return () => {
      cancelled = true;
    };
  }, [eligible]);

  useEffect(() => {
    if (!eligible || link || !hubId) return;
    let cancelled = false;
    checkSeq.current += 1;
    setRemoteProjects(null);
    setRemoteProjectId('');
    setCheck(null);
    setError(null);
    api
      .listRemoteHubProjects(hubId)
      .then((res) => {
        if (!cancelled) setRemoteProjects(res.projects);
      })
      .catch((err) => {
        if (!cancelled) setError(errorMessage(err, 'Could not list projects on that Hub'));
      });
    return () => {
      cancelled = true;
    };
  }, [eligible, link, hubId]);

  const runCheck = useCallback(
    async (pid: string) => {
      if (mutatingRef.current) return;
      const seq = ++checkSeq.current;
      setCheck(null);
      setError(null);
      if (!pid) {
        setChecking(false);
        return;
      }
      setChecking(true);
      try {
        const res = await api.checkProjectRemoteLink(project.id, hubId, pid);
        if (seq !== checkSeq.current) return;
        setCheck(res);
        setRemoteName(res.suggestedRemoteName);
        setRepointName(res.remotes[0]?.name ?? '');
        if (res.github) setTransport(res.github.transport);
      } catch (err) {
        if (seq !== checkSeq.current) return;
        setError(errorMessage(err, 'Could not check the git remotes'));
      } finally {
        if (seq === checkSeq.current) setChecking(false);
      }
    },
    [project?.id, hubId],
  );

  if (!eligible || !available || hubs === null) return null;

  const doLink = async (gitRemote?: { action: 'add' | 'set-url'; name: string }) => {
    // Submit what the shown check was for, never a selection it does not describe.
    if (mutatingRef.current) return;
    if (!check || check.hubId !== hubId || check.remoteProject.id !== remoteProjectId) return;
    mutatingRef.current = true;
    setMutating('link');
    setError(null);
    try {
      await api.linkProjectRemote(project.id, {
        hubId: check.hubId,
        remoteProjectId: check.remoteProject.id,
        ...(check.github ? { transport } : {}),
        gitRemote,
      });
      onProjectsChange?.();
    } catch (err) {
      setError(errorMessage(err, 'Could not link the project'));
    } finally {
      mutatingRef.current = false;
      setMutating(null);
    }
  };

  const doUnlink = async () => {
    if (!link || mutatingRef.current) return;
    const ok = window.confirm(
      `Unlink ${project.name || project.id} from ${link.projectName}? The project keeps working locally, and the git remote "${link.gitRemoteName}" stays in the folder.`,
    );
    if (!ok) return;
    mutatingRef.current = true;
    setMutating('unlink');
    try {
      await api.unlinkProjectRemote(project.id);
      onProjectsChange?.();
    } catch (err) {
      showToast?.(errorMessage(err, 'Could not unlink'), 'error');
    } finally {
      mutatingRef.current = false;
      setMutating(null);
    }
  };

  const linkedHub = link ? hubs.find((h) => h.id === link.hubId) : null;
  const linkedGithub = githubLinkLabel(link);
  const newRemoteUrl = check?.github ? check.github.urls[transport] : check?.expectedUrl;

  return (
    <div className="space-y-2" data-testid={`project-remote-link-${project.id}`}>
      <div>
        <span className="text-sm text-gray-200">Remote Hub</span>
        <p className="text-xs text-gray-500">
          Link this folder to a project on a remote Hub so its cards, wiki, and Finalize use that
          project.
        </p>
      </div>

      {link ? (
        <div className="flex items-center justify-between gap-3 rounded-md border border-gray-800 bg-gray-900/40 px-3 py-2">
          <div className="min-w-0 text-xs text-gray-300">
            <div className="truncate" data-testid="project-remote-link-summary">
              Linked to <span className="font-medium text-gray-100">{link.projectName}</span> on{' '}
              {hubHost(link.hubUrl)}
            </div>
            {linkedGithub && (
              <div className="truncate text-gray-400" data-testid="project-remote-link-github">
                {linkedGithub}
              </div>
            )}
            <div className="text-gray-500">
              Git remote <code>{link.gitRemoteName}</code>
              {(!linkedHub || linkedHub.status === 'signed_out') && (
                <span className="ml-2 text-amber-300">
                  {linkedHub ? 'Signed out of this Hub' : 'This Hub was removed'}
                </span>
              )}
            </div>
          </div>
          <button
            type="button"
            onClick={doUnlink}
            disabled={mutating !== null}
            className="rounded-md border border-gray-700 px-2 py-1 text-xs text-gray-300 hover:bg-gray-800 disabled:opacity-50"
            data-testid="project-remote-unlink"
          >
            Unlink
          </button>
        </div>
      ) : hubs.length === 0 ? (
        <p className="text-xs text-gray-400" data-testid="project-remote-link-no-hubs">
          No remote Hub is signed in.{' '}
          <button
            type="button"
            className="text-blue-400 hover:underline"
            onClick={() =>
              window.dispatchEvent(
                new CustomEvent(OPEN_VIEW_EVENT, { detail: { view: 'settings:remote-hubs' } }),
              )
            }
          >
            Add one in Remote Hubs settings
          </button>
          .
        </p>
      ) : (
        <div className="space-y-2">
          <div className="flex flex-wrap gap-2">
            <select
              value={hubId}
              onChange={(e) => setHubId(e.target.value)}
              disabled={mutating !== null}
              className="rounded-md border border-gray-700 bg-gray-900 px-2 py-1 text-xs text-gray-200 disabled:opacity-50"
              aria-label="Remote Hub"
              data-testid="project-remote-link-hub"
            >
              {hubs.map((h) => (
                <option key={h.id} value={h.id}>
                  {hubHost(h.url)}
                  {h.status === 'signed_out' ? ' (signed out)' : ''}
                </option>
              ))}
            </select>
            <select
              value={remoteProjectId}
              onChange={(e) => {
                setRemoteProjectId(e.target.value);
                void runCheck(e.target.value);
              }}
              disabled={!remoteProjects || mutating !== null}
              className="rounded-md border border-gray-700 bg-gray-900 px-2 py-1 text-xs text-gray-200 disabled:opacity-50"
              aria-label="Remote project"
              data-testid="project-remote-link-project"
            >
              <option value="">{remoteProjects ? 'Pick a project' : 'Loading projects'}</option>
              {(remoteProjects ?? []).map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
            {(checking || mutating !== null) && (
              <Loader2 size={14} className="mt-1 animate-spin text-gray-400" />
            )}
          </div>

          {check && (
            <div className="space-y-2 text-xs" data-testid="project-remote-link-check">
              <p className={check.verdict === 'matched' ? 'text-emerald-300' : 'text-amber-300'}>
                {check.message}
              </p>
              {check.verdict === 'matched' && (
                <button
                  type="button"
                  onClick={() => doLink()}
                  disabled={mutating !== null || checking}
                  className="rounded-md bg-blue-600 px-3 py-1 text-white hover:bg-blue-500 disabled:opacity-50"
                  data-testid="project-remote-link-submit"
                >
                  Link
                </button>
              )}
              {check.verdict === 'missing' && (
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-gray-400">Add remote</span>
                    <input
                      value={remoteName}
                      onChange={(e) => setRemoteName(e.target.value)}
                      disabled={mutating !== null}
                      className="w-28 rounded-md border border-gray-700 bg-gray-900 px-2 py-1 text-gray-200"
                      aria-label="New remote name"
                    />
                    {check.github && (
                      <select
                        value={transport}
                        onChange={(e) => setTransport(e.target.value as GitTransportWire)}
                        disabled={mutating !== null}
                        className="rounded-md border border-gray-700 bg-gray-900 px-2 py-1 text-gray-200"
                        aria-label="Remote transport"
                        data-testid="project-remote-link-transport"
                      >
                        <option value="https">HTTPS</option>
                        <option value="ssh">SSH</option>
                      </select>
                    )}
                    <span className="truncate text-gray-500" data-testid="project-remote-link-url">
                      {newRemoteUrl}
                    </span>
                    <button
                      type="button"
                      onClick={() => doLink({ action: 'add', name: remoteName.trim() })}
                      disabled={mutating !== null || checking || !remoteName.trim()}
                      className="rounded-md bg-blue-600 px-3 py-1 text-white hover:bg-blue-500 disabled:opacity-50"
                      data-testid="project-remote-link-add"
                    >
                      Add remote and link
                    </button>
                  </div>
                  {check.remotes.length > 0 && (
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-gray-400">Or point</span>
                      <select
                        value={repointName}
                        onChange={(e) => setRepointName(e.target.value)}
                        disabled={mutating !== null}
                        className="rounded-md border border-gray-700 bg-gray-900 px-2 py-1 text-gray-200"
                        aria-label="Existing remote"
                      >
                        {check.remotes.map((r) => (
                          <option key={r.name} value={r.name}>
                            {r.name}
                          </option>
                        ))}
                      </select>
                      <span className="text-gray-400">at it</span>
                      <button
                        type="button"
                        onClick={() => doLink({ action: 'set-url', name: repointName })}
                        disabled={mutating !== null || checking || !repointName}
                        className="rounded-md border border-gray-700 px-3 py-1 text-gray-300 hover:bg-gray-800 disabled:opacity-50"
                        data-testid="project-remote-link-repoint"
                      >
                        Repoint and link
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
          {error && (
            <p className="text-xs text-red-400" data-testid="project-remote-link-error">
              {error}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

import { useEffect, useState } from 'react';
import { Cloud } from 'lucide-react';
import { api, type ProjectRemoteLinkWire } from '../utils/api';
import { isLocalBundledDeployment } from '../utils/auth';
import { githubLinkLabel, hubHost } from './ProjectRemoteLinkSection';
import { LOCAL_LINKED_SESSION_TOOLTIP } from '../utils/sessionDerivedState';

/**
 * Session header chip for a local project linked to a remote Hub project.
 * Shows a signed-out state when the Hub no longer accepts the saved key.
 *
 * In a gateway project the Hub owns most sessions, so the Local pill marks
 * only the project's local sessions (`localSession`). Without the gateway
 * every session of the project runs here and carries it.
 */
export default function RemoteLinkBadge({
  link,
  localSession = false,
}: {
  link: ProjectRemoteLinkWire | null;
  localSession?: boolean;
}) {
  const [signedOut, setSignedOut] = useState(false);
  const hubId = link?.hubId;

  useEffect(() => {
    setSignedOut(false);
    if (!hubId || !isLocalBundledDeployment()) return;
    let cancelled = false;
    api
      .listRemoteHubs()
      .then((res) => {
        if (cancelled || !res.available) return;
        const hub = res.hubs.find((h) => h.id === hubId);
        setSignedOut(!hub || hub.status === 'signed_out');
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [hubId]);

  if (!link || !isLocalBundledDeployment()) return null;
  const host = hubHost(link.hubUrl);
  const github = githubLinkLabel(link);
  const githubSuffix = github ? `. ${github}` : '';
  const showLocal = localSession || !link.gateway;
  const linkTitle = `Linked to ${link.projectName} on ${host}${githubSuffix}`;
  const prefix = localSession
    ? `${LOCAL_LINKED_SESSION_TOOLTIP} `
    : showLocal
      ? 'Local session. '
      : '';
  return (
    <span
      className={`hidden sm:inline-flex flex-shrink min-w-0 max-w-[16rem] items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] ${
        signedOut
          ? 'border-amber-800 bg-amber-950/40 text-amber-300'
          : 'border-gray-700 bg-gray-800 text-gray-300'
      }`}
      title={
        signedOut
          ? `${prefix}${linkTitle}. Signed out of this Hub; sign in again in Remote Hubs settings.`
          : `${prefix}${linkTitle}`
      }
      data-testid="topbar-remote-link"
    >
      {showLocal && (
        <span
          className="flex-shrink-0 rounded bg-emerald-900/60 px-1 text-[10px] font-medium uppercase tracking-wide text-emerald-300"
          data-testid="topbar-local-badge"
        >
          Local
        </span>
      )}
      <Cloud size={11} className="flex-shrink-0" />
      <span className="truncate">
        {signedOut ? `Signed out of ${host}` : `Linked to ${link.projectName} on ${host}`}
      </span>
      {github && !signedOut && (
        <span className="min-w-0 truncate text-gray-400" data-testid="topbar-remote-link-github">
          {github}
        </span>
      )}
    </span>
  );
}

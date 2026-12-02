import { useEffect, useState } from 'react';
import { Cloud } from 'lucide-react';
import { api, type ProjectRemoteLinkWire } from '../utils/api';
import { isLocalBundledDeployment } from '../utils/auth';
import { githubLinkLabel, hubHost } from './ProjectRemoteLinkSection';

/**
 * Session header chip for a local project linked to a remote Hub project.
 * Shows a signed-out state when the Hub no longer accepts the saved key.
 */
export default function RemoteLinkBadge({ link }: { link: ProjectRemoteLinkWire | null }) {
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
  return (
    <span
      className={`hidden sm:inline-flex flex-shrink min-w-0 max-w-[16rem] items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] ${
        signedOut
          ? 'border-amber-800 bg-amber-950/40 text-amber-300'
          : 'border-gray-700 bg-gray-800 text-gray-300'
      }`}
      title={
        signedOut
          ? `Local session. Linked to ${link.projectName} on ${host}${githubSuffix}. Signed out of this Hub; sign in again in Remote Hubs settings.`
          : `Local session. Linked to ${link.projectName} on ${host}${githubSuffix}`
      }
      data-testid="topbar-remote-link"
    >
      {/* A linked project runs on this machine; say so before the Hub it belongs to. */}
      <span
        className="flex-shrink-0 rounded bg-emerald-900/60 px-1 text-[10px] font-medium uppercase tracking-wide text-emerald-300"
        data-testid="topbar-local-badge"
      >
        Local
      </span>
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

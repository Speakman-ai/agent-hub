import { useEffect, useState } from 'react';
import { Cloud } from 'lucide-react';
import { api, type ProjectRemoteLinkWire } from '../utils/api';
import { isLocalBundledDeployment } from '../utils/auth';
import { hubHost } from './ProjectRemoteLinkSection';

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
  return (
    <span
      className={`hidden sm:inline-flex flex-shrink min-w-0 max-w-[16rem] items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] ${
        signedOut
          ? 'border-amber-800 bg-amber-950/40 text-amber-300'
          : 'border-gray-700 bg-gray-800 text-gray-300'
      }`}
      title={
        signedOut
          ? `Linked to ${link.projectName} on ${host}. Signed out of this Hub; sign in again in Remote Hubs settings.`
          : `Linked to ${link.projectName} on ${host}`
      }
      data-testid="topbar-remote-link"
    >
      <Cloud size={11} className="flex-shrink-0" />
      <span className="truncate">
        {signedOut ? `Signed out of ${host}` : `Linked to ${link.projectName} on ${host}`}
      </span>
    </span>
  );
}

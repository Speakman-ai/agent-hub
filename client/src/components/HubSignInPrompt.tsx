import { useEffect, useRef, useSyncExternalStore } from 'react';
import { Cloud, Loader2 } from 'lucide-react';
import { workbenchOverlay } from './codeview/workbenchOverlay';
import { api } from '../utils/api';
import { hubHost } from '@shared/utils/projectSwitcher';
import { subscribeHubAuthFailures, type HubAuthFailure } from '../utils/hubGatewayStatus';
import {
  cancelHubSignIn,
  hubSignInEntries,
  requestHubSignIn,
  startHubSignIn,
  subscribeHubSignIns,
} from '../utils/hubSignIn';

type PromptProject = {
  id: string;
  remoteLink?: { hubUrl?: string | null; gateway?: boolean | null } | null;
};

/**
 * The Hub URL and saved label behind a `hub_auth` failure: the failing
 * project's link, else the saved sign-in for the host in the error body.
 */
export async function hubForAuthFailure(
  failure: HubAuthFailure,
  projects: readonly PromptProject[],
): Promise<{ url: string; savedLabel: string | null } | null> {
  const linked = projects.find((p) => p.id === failure.projectId)?.remoteLink?.hubUrl ?? null;
  const host = (failure.hub ?? hubHost(linked))?.toLowerCase() ?? null;
  let saved: { url: string; label?: string | null } | null = null;
  try {
    const body = await api.listRemoteHubs();
    saved = body.hubs.find((h) => hubHost(h.url)?.toLowerCase() === host) ?? null;
  } catch {
    // The project's own link still names the Hub.
  }
  const url = saved?.url ?? linked ?? (host ? `https://${host}` : null);
  return url ? { url, savedLabel: saved?.label ?? null } : null;
}

/**
 * The desktop app's "Sign in to <Hub>" dialog. Opened by picking a project of
 * a signed-out Hub, or by a gateway request answered `hub_auth`; one at a time
 * per Hub (see `hubSignIn`). A `hub_auth` prompt waits for the person before
 * opening the Hub's login window.
 */
export default function HubSignInPrompt({ projects }: { projects: readonly PromptProject[] }) {
  const entries = useSyncExternalStore(subscribeHubSignIns, hubSignInEntries, hubSignInEntries);
  const projectsRef = useRef(projects);
  projectsRef.current = projects;

  useEffect(() => {
    // Failures that arrive together share one lookup per Hub.
    const resolving = new Set<string>();
    return subscribeHubAuthFailures((failure) => {
      const id = failure.hub?.toLowerCase() ?? `project:${failure.projectId}`;
      if (resolving.has(id)) return;
      resolving.add(id);
      void hubForAuthFailure(failure, projectsRef.current)
        .then((hub) => {
          if (hub) void requestHubSignIn({ ...hub, reason: 'hub_auth' });
        })
        .finally(() => resolving.delete(id));
    });
  }, []);

  const entry = entries.find((e) => e.prompt);
  if (!entry) return null;
  const title = `Sign in to ${entry.label}`;
  const cancel = () => cancelHubSignIn(entry.key);

  return (
    <div
      {...workbenchOverlay}
      className="fixed inset-0 z-[130] flex items-center justify-center bg-black/60 p-4"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      data-testid="hub-sign-in-prompt"
      data-hub={entry.key}
      data-phase={entry.phase}
    >
      <div className="w-full max-w-sm space-y-3 rounded-lg border border-gray-800 bg-gray-900 p-5 text-gray-200 shadow-xl">
        <div className="flex items-center gap-2">
          <Cloud size={16} className="flex-shrink-0 text-gray-400" />
          <h2 className="truncate text-base font-semibold" title={entry.url}>
            {title}
          </h2>
        </div>
        {entry.phase === 'confirm' && (
          <p className="text-sm text-gray-400">
            This computer is no longer signed in to {entry.label}. Sign in to keep using its
            projects.
          </p>
        )}
        {entry.phase === 'signing_in' && (
          <p className="flex items-center gap-2 text-sm text-gray-400">
            <Loader2 size={14} className="flex-shrink-0 animate-spin" />
            Finish signing in in the window that opened.
          </p>
        )}
        {entry.phase === 'error' && (
          <p role="alert" className="text-sm text-red-300">
            {entry.error}
          </p>
        )}
        <div className="flex justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={cancel}
            data-testid="hub-sign-in-prompt-cancel"
            className="rounded-md px-3 py-1.5 text-sm text-gray-300 hover:bg-gray-800"
          >
            Cancel
          </button>
          {entry.phase !== 'signing_in' && (
            <button
              type="button"
              onClick={() => startHubSignIn(entry.key)}
              data-testid="hub-sign-in-prompt-start"
              className="rounded-md bg-blue-600 px-3 py-1.5 text-sm text-white hover:bg-blue-500"
            >
              {entry.phase === 'error' ? 'Try again' : 'Sign in'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

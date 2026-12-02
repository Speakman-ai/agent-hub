import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Laptop, Loader2, X } from 'lucide-react';
import Tooltip from './Tooltip';
import { getApiBase } from '../utils/connection';
import { isLocalBundledDeployment } from '../utils/auth';

type Bridge = NonNullable<Window['electronAPI']>;
type LinkStatus = { linked: boolean; folderName?: string };
type SidebarProject = { id: string; name?: string };

export const LOCAL_SESSION_LABEL = 'New local session';
export const LOCAL_SESSION_PICK_LABEL = 'New local session (pick or clone a folder)';

/** The Hub base this page is served from, e.g. `https://hub.example.com`. */
export function currentHubUrl(): string {
  const api = new URL(getApiBase(), window.location.href);
  api.search = '';
  api.hash = '';
  return api.href.replace(/\/api\/?$/, '');
}

/**
 * The desktop bridge, when this page may start local sessions: a remote Hub
 * page inside the Electron app. Browsers, mobile and the local UI get null
 * (the preload only exposes the bridge on configured remote Hub pages).
 */
export function localSessionBridge(): Bridge | null {
  if (typeof window === 'undefined') return null;
  const bridge = window.electronAPI;
  if (
    !bridge ||
    (typeof bridge.prepareLocalSession !== 'function' &&
      typeof bridge.startLocalSession !== 'function')
  ) {
    return null;
  }
  if (isLocalBundledDeployment()) return null;
  return bridge;
}

function LocalSessionButton({
  agentId,
  status,
  busy,
  onVisible,
  onStart,
}: {
  agentId: string;
  status: LinkStatus | undefined;
  busy: boolean;
  onVisible: () => void;
  onStart: () => void;
}) {
  useEffect(() => {
    onVisible();
  }, [onVisible]);
  const label = status?.linked ? LOCAL_SESSION_LABEL : LOCAL_SESSION_PICK_LABEL;
  return (
    <Tooltip label={label}>
      <button
        type="button"
        onClick={onStart}
        disabled={busy}
        aria-label={label}
        aria-busy={busy || undefined}
        className="inline-flex w-6 h-6 items-center justify-center rounded text-gray-600 hover:bg-gray-800/60 hover:text-gray-300 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
        data-testid={`session-new-local-${agentId}`}
      >
        {busy ? <Loader2 size={14} className="animate-spin" /> : <Laptop size={14} />}
      </button>
    </Tooltip>
  );
}

/** Tries and spacing while the Hub learns about a folder linked just now. */
export const RUNNER_CREATE_ATTEMPTS = 5;
export const RUNNER_CREATE_RETRY_MS = 1_000;

/**
 * Create the cloud session on this machine's runner. A folder linked a moment
 * ago, or a runner that is still connecting, answers 409 until the Hub hears
 * from it, so a 409 is retried a few times.
 */
export async function openRunnerSessionWithRetry(
  open: (agentId: string, machineId: string) => Promise<unknown>,
  agentId: string,
  machineId: string,
  wait: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await open(agentId, machineId);
      return;
    } catch (err) {
      const status = (err as { status?: number })?.status;
      if (status !== 409 || attempt >= RUNNER_CREATE_ATTEMPTS) throw err;
      await wait(RUNNER_CREATE_RETRY_MS);
    }
  }
}

/**
 * Sidebar wiring for the desktop "New local session" action. Returns null
 * when the bridge is missing so the sidebar renders nothing extra.
 *
 * With a current desktop app the bridge only makes sure a folder is linked
 * and names this machine; `openRunnerSession` then creates the session on
 * the Hub with this machine as its runner and opens it in this window.
 * Older desktop apps only offer `startLocalSession`, which opens a window of
 * their own.
 */
export function useLocalSessionLauncher(
  bridge: Bridge | null,
  opts: { openRunnerSession?: (agentId: string, machineId: string) => Promise<unknown> } = {},
): {
  renderAction: (agentId: string, project: SidebarProject) => ReactNode;
  renderFeedback: (agentId: string) => ReactNode;
} | null {
  const [statusByProject, setStatusByProject] = useState<Record<string, LinkStatus>>({});
  const [busyAgentId, setBusyAgentId] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [progress, setProgress] = useState<string | null>(null);
  const busyProjectId = useRef<string | null>(null);

  useEffect(() => {
    const subscribe = bridge?.onLocalSessionProgress;
    if (typeof subscribe !== 'function') return;
    const off = subscribe((data) => {
      if (!data || data.projectId !== busyProjectId.current) return;
      if (typeof data.message === 'string' && data.message) setProgress(data.message);
    });
    return typeof off === 'function' ? off : undefined;
  }, [bridge]);
  const requested = useRef(new Set<string>());
  const visibleHandlers = useRef(new Map<string, () => void>());

  const loadStatus = useCallback(
    (projectId: string, force = false) => {
      const ask = bridge?.localSessionStatus;
      if (typeof ask !== 'function') return;
      if (!force && requested.current.has(projectId)) return;
      requested.current.add(projectId);
      Promise.resolve(ask({ hubUrl: currentHubUrl(), projectId }))
        .then((status) => {
          if (!status || typeof status.linked !== 'boolean') return;
          setStatusByProject((prev) => ({ ...prev, [projectId]: status }));
        })
        .catch(() => {
          requested.current.delete(projectId);
        });
    },
    [bridge],
  );

  // Stable per project so the button's mount effect runs once.
  const onVisibleFor = (projectId: string) => {
    let fn = visibleHandlers.current.get(projectId);
    if (!fn) {
      fn = () => loadStatus(projectId);
      visibleHandlers.current.set(projectId, fn);
    }
    return fn;
  };

  const start = async (agentId: string, project: SidebarProject) => {
    if (!bridge || busyAgentId) return;
    const prepare = opts.openRunnerSession ? bridge.prepareLocalSession : undefined;
    if (!prepare && !bridge.startLocalSession) return;
    setBusyAgentId(agentId);
    busyProjectId.current = project.id;
    setProgress(null);
    setErrors((prev) => {
      if (!(agentId in prev)) return prev;
      const next = { ...prev };
      delete next[agentId];
      return next;
    });
    const request = {
      hubUrl: currentHubUrl(),
      projectId: project.id,
      agentId,
      ...(project.name ? { projectName: project.name } : {}),
    };
    try {
      const result = prepare ? await prepare(request) : await bridge.startLocalSession!(request);
      if (result?.ok && prepare && 'machineId' in result) {
        setProgress(`Starting the session on ${result.machineName}...`);
        await openRunnerSessionWithRetry(opts.openRunnerSession!, agentId, result.machineId);
        loadStatus(project.id, true);
      } else if (result?.ok) {
        loadStatus(project.id, true);
      } else if (result && !result.cancelled) {
        setErrors((prev) => ({
          ...prev,
          [agentId]: result.error || 'Could not start the local session.',
        }));
      }
    } catch (err) {
      setErrors((prev) => ({
        ...prev,
        [agentId]: (err as Error)?.message || 'Could not start the local session.',
      }));
    } finally {
      busyProjectId.current = null;
      setProgress(null);
      setBusyAgentId(null);
    }
  };

  if (!bridge) return null;

  return {
    renderAction: (agentId, project) => (
      <LocalSessionButton
        agentId={agentId}
        status={statusByProject[project.id]}
        busy={busyAgentId === agentId}
        onVisible={onVisibleFor(project.id)}
        onStart={() => void start(agentId, project)}
      />
    ),
    renderFeedback: (agentId) => {
      if (busyAgentId === agentId && progress) {
        return (
          <div
            role="status"
            className="mt-1 ml-1 mr-1 flex items-center gap-1.5 rounded border border-gray-800 bg-gray-900/60 px-2 py-1 text-[11px] text-gray-400"
            data-testid={`session-new-local-progress-${agentId}`}
          >
            <Loader2 size={12} className="flex-shrink-0 animate-spin" />
            <span className="flex-1 min-w-0 truncate" title={progress}>
              {progress}
            </span>
          </div>
        );
      }
      const error = errors[agentId];
      if (!error) return null;
      return (
        <div
          role="alert"
          className="mt-1 ml-1 mr-1 flex items-start gap-1.5 rounded border border-red-900/60 bg-red-950/40 px-2 py-1 text-[11px] text-red-300"
          data-testid={`session-new-local-error-${agentId}`}
        >
          <span className="flex-1 min-w-0 break-words">{error}</span>
          <button
            type="button"
            aria-label="Dismiss"
            onClick={() =>
              setErrors((prev) => {
                const next = { ...prev };
                delete next[agentId];
                return next;
              })
            }
            className="flex-shrink-0 text-red-400 hover:text-red-200"
          >
            <X size={12} />
          </button>
        </div>
      );
    },
  };
}

export type StartupView = 'desktop-setup' | 'adaptive-wizard' | null;

/** Where the app lands after setup status loads. */
export function startupView(args: {
  desktopSetupFirst: boolean;
  firstRun: boolean;
  hasAnyAiCredentials: boolean | undefined;
}): StartupView {
  if (args.desktopSetupFirst) return 'desktop-setup';
  if (args.firstRun && args.hasAnyAiCredentials !== false) return 'adaptive-wizard';
  return null;
}

/** The screens startup navigation may open on an empty install; a restored project replaces them. */
export function isStartupSetupView(view: string | null | undefined): boolean {
  return view === 'desktop-setup' || view === 'new-project-adaptive';
}

/**
 * Where a restored start project may replace what is shown: the setup
 * screens and the default Hub page a bare launch lands on. A deep-linked
 * page keeps its place.
 */
export function isStartupLandingView(view: string | null | undefined): boolean {
  return isStartupSetupView(view) || view === 'hub';
}

/**
 * The desktop app's pending start project: after saved remote-mode
 * connections were turned into Hub projects, the window opens on the project
 * that was active there. Reading does not consume it; see
 * `acknowledgeStartupProject`.
 */
export function readStartupProjectId(electronAPI: Window['electronAPI']): string | null {
  try {
    const id = electronAPI?.peekStartupProjectId?.();
    return typeof id === 'string' && id ? id : null;
  } catch {
    return null;
  }
}

/** The window opened on `projectId`: main stops handing it out. */
export function acknowledgeStartupProject(
  electronAPI: Window['electronAPI'],
  projectId: string,
): void {
  try {
    electronAPI?.acknowledgeStartupProjectId?.(projectId);
  } catch {
    // Still pending: the next page load opens on it again.
  }
}

/**
 * Call `onProject` with the pending start project when main reports that a
 * slow migration produced it after this page loaded. Returns an unsubscribe.
 */
export function subscribeStartupProjectReady(
  electronAPI: Window['electronAPI'],
  onProject: (projectId: string) => void,
): () => void {
  const subscribe = electronAPI?.onStartupProjectReady;
  if (typeof subscribe !== 'function') return () => {};
  return subscribe(() => {
    const id = readStartupProjectId(electronAPI);
    if (id) onProject(id);
  });
}

/** The agent to select for the start project, or null to keep the usual choice. */
export function startupAgentId(
  projects: Array<{ id: string; agents?: Array<{ id: string }> }>,
  startupProjectId: string | null,
): string | null {
  if (!startupProjectId) return null;
  return projects.find((p) => p.id === startupProjectId)?.agents?.[0]?.id ?? null;
}

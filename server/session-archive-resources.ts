/**
 * What an archived session still holds outside its row: its agent browser and
 * script browser, background shells, the pending native-background-Bash
 * notice, its session environment and its SideBar.
 *
 * The archive routes in `routes/sessions.ts` also stop the session's preview,
 * which only a project session has. A session closed by the server itself (a
 * Server Agent background run, `hub-relay.ts`) releases the rest through here.
 */
import { closeBrowserSession } from './browser.js';
import { scriptBrowserRegistryId } from './browser-screencast-target.js';
import { clearEphemeralBackgroundBash } from './ephemeral-background-bash.js';
import { closeSidebars } from './session-sidebar.js';

type CloseSidebarsArgs = Parameters<typeof closeSidebars>[0];

export interface ArchiveResourceDeps {
  stmts: CloseSidebarsArgs['stmts'];
  activeProcesses?: CloseSidebarsArgs['activeProcesses'];
  backgroundShellRuntime?: { stopBySessionId: (sessionId: string) => Promise<unknown> } | null;
  backgroundShellWatcher?: { forgetSession: (sessionId: string) => void } | null;
  disposeSessionEnv?: (sessionId: string) => Promise<unknown>;
  /** Overridable for tests. */
  closeBrowser?: (registryId: string) => Promise<unknown>;
}

function warn(what: string, sessionId: string, err: unknown): void {
  console.warn(
    `[session-archive] ${what} failed (${sessionId}):`,
    err instanceof Error ? err.message : String(err),
  );
}

/** Close the session's agent browser and its script browser. Never throws. */
export function closeSessionBrowsers(
  sessionId: string,
  close: (registryId: string) => Promise<unknown> = closeBrowserSession,
): Promise<void> {
  return Promise.all(
    [sessionId, scriptBrowserRegistryId(sessionId)].map((id) =>
      Promise.resolve()
        .then(() => close(id))
        .catch((err) => warn('closeBrowserSession', id, err)),
    ),
  ).then(() => undefined);
}

/**
 * Release everything above for a session that will take no further turn.
 * Each part is best effort: one failing does not keep the others held.
 */
export async function releaseArchivedSessionResources(
  deps: ArchiveResourceDeps,
  sessionId: string,
): Promise<void> {
  const guarded = async (what: string, run: () => unknown): Promise<void> => {
    try {
      await run();
    } catch (err) {
      warn(what, sessionId, err);
    }
  };
  await guarded('clearEphemeralBackgroundBash', () => clearEphemeralBackgroundBash(sessionId));
  // Before the kill, so no wake turn is dispatched into the closing session.
  await guarded('background-shell forgetSession', () =>
    deps.backgroundShellWatcher?.forgetSession(sessionId),
  );
  await Promise.all([
    closeSessionBrowsers(sessionId, deps.closeBrowser),
    guarded('background-shell stopBySessionId', () =>
      deps.backgroundShellRuntime?.stopBySessionId(sessionId),
    ),
    guarded('disposeSessionEnv', () => deps.disposeSessionEnv?.(sessionId)),
  ]);
  await guarded('closeSidebars', () =>
    closeSidebars({
      stmts: deps.stmts,
      parentId: sessionId,
      activeProcesses: deps.activeProcesses,
    }),
  );
}

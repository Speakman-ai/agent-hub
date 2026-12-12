/**
 * Help > Replay Tour: ask the page in the main window to replay the main
 * tour. The page (local UI or a Hub page, both the same web app) listens for
 * this window event in `client/src/tour/controller.ts` and sets the ready flag
 * while it listens.
 */

export const REPLAY_TOUR_EVENT = 'agenthub:replay-tour';
export const REPLAY_TOUR_READY_FLAG = '__agentHubReplayTourReady';

/** Dispatches the replay when the app listens; evaluates to whether it did. */
export function replayTourScript(tourId = 'main'): string {
  return `(() => { if (!window.${REPLAY_TOUR_READY_FLAG}) return false; window.dispatchEvent(new CustomEvent('${REPLAY_TOUR_EVENT}', { detail: { tourId: ${JSON.stringify(tourId)} } })); return true; })()`;
}

export const REPLAY_RETRY_MS = 500;
/** A window that has not mounted the app by then is not going to (sign-in, error page). */
export const REPLAY_GIVE_UP_MS = 30_000;

export interface ReplayTourWindow {
  isDestroyed(): boolean;
  isMinimized(): boolean;
  restore(): void;
  show(): void;
  focus(): void;
  webContents: { executeJavaScript(code: string): Promise<unknown> };
}

/**
 * Raise the window and send the replay, retrying until the page says its
 * listener handled it. A window just created may not have started loading, or
 * may still show the previous page, so load events are not enough.
 */
export function replayTourInWindow(
  win: ReplayTourWindow,
  setTimer: (fn: () => void, ms: number) => unknown = (fn, ms) => setTimeout(fn, ms),
): void {
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  let waited = 0;
  const attempt = () => {
    if (win.isDestroyed()) return;
    void win.webContents
      .executeJavaScript(replayTourScript())
      .catch(() => false)
      .then((handled) => {
        if (handled === true || win.isDestroyed()) return;
        waited += REPLAY_RETRY_MS;
        if (waited <= REPLAY_GIVE_UP_MS) setTimer(attempt, REPLAY_RETRY_MS);
      });
  };
  attempt();
}

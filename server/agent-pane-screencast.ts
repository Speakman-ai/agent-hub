/**
 * Browser feed for the Agent browser pane: the session's own Chromiums
 * (public-web, preview, script). `hub-screencast.ts` wraps this source so a
 * desktop-run session shows its machine's preview window instead.
 */
import { chatSessionIdOfBrowserRegistryId } from './browser-screencast-target.js';
import { subscribeBrowserToolOpActivity } from './browser.js';
import {
  attachBrowserScreencastViewer,
  dispatchBrowserViewerInput,
  isAgentDrivingBrowser,
  navigateBrowserViewer,
  type BrowserViewerInput,
  type BrowserViewerInputResult,
  type BrowserViewerNavigateResult,
  type ScreencastViewer,
} from './browser-screencast.js';

export interface AgentPaneBrowserSource {
  attach(chatSessionId: string, viewer: ScreencastViewer): () => void;
  input(chatSessionId: string, input: BrowserViewerInput): Promise<BrowserViewerInputResult>;
  navigate(chatSessionId: string, url: string): Promise<BrowserViewerNavigateResult>;
  isAgentDriving(chatSessionId: string): boolean;
  /** Fires with a chat session id whenever an op starts or ends on one of its Chromiums. */
  subscribeActivity(listener: (chatSessionId: string) => void): () => void;
}

export const defaultAgentPaneBrowserSource: AgentPaneBrowserSource = {
  attach: attachBrowserScreencastViewer,
  input: dispatchBrowserViewerInput,
  navigate: navigateBrowserViewer,
  isAgentDriving: isAgentDrivingBrowser,
  subscribeActivity: (listener) =>
    subscribeBrowserToolOpActivity((ev) => {
      listener(chatSessionIdOfBrowserRegistryId(ev.id));
    }),
};

/**
 * Streams a desktop-run session's script browser to its Hub's Agent browser
 * pane.
 *
 * For a desktop-run session the agent's Playwright scripts connect to the
 * script browser of this machine's local server (the script-browser route is
 * machine-owned), while the pane is served by the Hub. Electron main streams
 * the hidden preview window itself and forwards the screencast frames here
 * as well; this module answers for the script browser, tagging what it sends
 * `surface: 'script'` so the Hub can tell the two apart.
 *
 * Only a Hub that asked with `script: true` on `screencast-start` gets these
 * frames; an older Hub would take them for the preview window's. Input is
 * applied only when the Hub addressed it to the script surface.
 */
import type {
  HubToRunnerFrame,
  RunnerToHubFrame,
} from '../../shared/utils/desktopRunnerProtocol.js';
import { SCREENCAST_FRAME_MAX_BASE64 } from '../../shared/utils/desktopRunnerProtocol.js';
import { scriptBrowserRegistryId } from '../browser-screencast-target.js';
import {
  attachBrowserRegistryViewer,
  dispatchRegistryViewerInput,
  type BrowserViewerInput,
  type BrowserViewerInputResult,
  type ScreencastViewer,
} from '../browser-screencast.js';

type ScreencastHubFrame = Extract<
  HubToRunnerFrame,
  { type: 'screencast-start' | 'screencast-stop' | 'screencast-input' }
>;

export interface LocalScriptScreencastDeps {
  send(hubUrl: string, frame: RunnerToHubFrame): void;
  /** Normalized key of a Hub URL, so one Hub's frames never stop another's stream. */
  hubKeyOf(hubUrl: string): string;
  attach?: (registryId: string, viewer: ScreencastViewer) => () => void;
  input?: (registryId: string, input: BrowserViewerInput) => Promise<BrowserViewerInputResult>;
}

interface Sub {
  hubUrl: string;
  hubKey: string;
  sessionId: string;
  detach: () => void;
}

const subKey = (hubKey: string, sessionId: string) => `${hubKey}\n${sessionId}`;

export function createLocalScriptScreencast(deps: LocalScriptScreencastDeps) {
  const attach = deps.attach ?? attachBrowserRegistryViewer;
  const applyInput = deps.input ?? dispatchRegistryViewerInput;
  const subs = new Map<string, Sub>();

  function stop(key: string) {
    const sub = subs.get(key);
    if (!sub) return;
    subs.delete(key);
    sub.detach();
  }

  function start(hubUrl: string, frame: Extract<ScreencastHubFrame, { type: 'screencast-start' }>) {
    const hubKey = deps.hubKeyOf(hubUrl);
    const key = subKey(hubKey, frame.sessionId);
    stop(key);
    if (!frame.script) return;
    const sessionId = frame.sessionId;
    const sub: Sub = { hubUrl, hubKey, sessionId, detach: () => {} };
    subs.set(key, sub);
    const live = () => subs.get(key) === sub;
    sub.detach = attach(scriptBrowserRegistryId(sessionId), {
      id: `hub-relay:${key}`,
      maxWidth: frame.maxWidth,
      maxHeight: frame.maxHeight,
      quality: frame.quality,
      onState: (state) => {
        if (!live()) return;
        deps.send(hubUrl, {
          type: 'screencast-state',
          sessionId,
          status: state.status,
          url: state.url,
          viewport: state.viewport,
          busy: false,
          surface: 'script',
        });
      },
      onFrame: (f) => {
        if (!live() || f.data.length > SCREENCAST_FRAME_MAX_BASE64) return;
        const width = f.width || f.viewportWidth;
        const height = f.height || f.viewportHeight;
        if (!width || !height) return;
        deps.send(hubUrl, {
          type: 'screencast-frame',
          sessionId,
          data: f.data,
          width,
          height,
          viewportWidth: f.viewportWidth || width,
          viewportHeight: f.viewportHeight || height,
          url: f.url,
          surface: 'script',
        });
      },
    });
  }

  async function input(
    hubUrl: string,
    frame: Extract<ScreencastHubFrame, { type: 'screencast-input' }>,
  ) {
    const key = subKey(deps.hubKeyOf(hubUrl), frame.sessionId);
    if (frame.surface !== 'script' || !subs.has(key)) return;
    const r = await applyInput(scriptBrowserRegistryId(frame.sessionId), frame.input);
    deps.send(hubUrl, {
      type: 'screencast-input-result',
      sessionId: frame.sessionId,
      inputId: frame.inputId,
      ok: r.ok,
      ...(r.ok
        ? {}
        : { code: r.code === 'no_desktop' ? 'no_browser' : r.code, message: r.message }),
    });
  }

  return {
    /** Handle a screencast frame main forwarded; other frame types are ignored. */
    handleHubFrame(hubUrl: string, frame: HubToRunnerFrame): void {
      switch (frame.type) {
        case 'screencast-start':
          start(hubUrl, frame);
          return;
        case 'screencast-stop':
          stop(subKey(deps.hubKeyOf(hubUrl), frame.sessionId));
          return;
        case 'screencast-input':
          void input(hubUrl, frame);
          return;
        default:
          return;
      }
    },
    /** The Hub's connection ended: stop everything it watched. */
    hubClosed(hubUrl: string): void {
      const hubKey = deps.hubKeyOf(hubUrl);
      for (const [key, sub] of [...subs]) if (sub.hubKey === hubKey) stop(key);
    },
    activeCount(): number {
      return subs.size;
    },
  };
}

export type LocalScriptScreencast = ReturnType<typeof createLocalScriptScreencast>;

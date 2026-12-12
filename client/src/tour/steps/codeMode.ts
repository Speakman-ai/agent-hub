import { codeViewApi, type CodeViewApi } from '../../components/codeview/codeViewModel';
import type { TourDefinition, TourStepAction } from '../types';

/**
 * The editor step's button: opens the Agent Hub extension's walkthrough in
 * the shown session's editor, through the desktop app's editor bridge. None
 * where there is no bridge (the web, a desktop app without the files call).
 */
export function openEditorWalkthroughAction(api: CodeViewApi | null): TourStepAction | undefined {
  const files = api?.files;
  if (!api || typeof files !== 'function') return undefined;
  return {
    label: 'Open editor walkthrough',
    run: () => {
      void api
        .getState()
        .then((state) => {
          const shown = state?.shown;
          if (!shown) return undefined;
          const { hubUrl, projectId, sessionId } = shown;
          return files({ hubUrl, projectId, sessionId, op: 'walkthrough' });
        })
        .catch(() => undefined);
    },
  };
}

/**
 * The Code mode tour, shown the first time the desktop Code view is on
 * screen. Steps 1 to 5 drop out when their control is not rendered (chat
 * collapsed, Changes rail hidden, no Finalize for the session); the browser
 * step points at Open browser and shows only while the session's preview
 * runs, because the editor's Browser tab is not part of this page. The
 * editor step always shows; in the desktop app its button opens the editor's
 * own walkthrough, which can point inside code-server where this tour cannot.
 */
export function codeModeTour(api: CodeViewApi | null): TourDefinition {
  const walkthrough = openEditorWalkthroughAction(api);
  return {
    id: 'code-mode',
    version: 1,
    parts: [{ id: 'code' }],
    steps: [
      {
        id: 'chat',
        part: 'code',
        anchor: 'code-chat',
        title: 'Chat',
        body: 'Same chat, next to the code.',
      },
      {
        id: 'changes',
        part: 'code',
        anchor: 'code-changes',
        title: 'Changes',
        body: 'Everything this session changed compared with the target branch.',
      },
      {
        id: 'commits',
        part: 'code',
        anchor: 'code-commits',
        title: 'Commits',
        body: 'The agent commits as it works. Each commit is listed here.',
      },
      {
        id: 'browser',
        part: 'code',
        anchor: 'code-browser',
        title: 'Open browser',
        body: 'Your running app. The agent can see and drive it too.',
      },
      {
        id: 'finalize',
        part: 'code',
        anchor: 'finalize-button',
        title: 'Finalize',
        body: "Ship from here when you're happy.",
      },
      {
        id: 'editor',
        part: 'code',
        anchor: 'code-editor',
        whenMissing: 'center',
        title: 'Editor',
        body: "There's more inside the editor.",
        ...(walkthrough ? { action: walkthrough } : {}),
      },
    ],
  };
}

export const CODE_MODE_TOUR: TourDefinition = codeModeTour(codeViewApi());

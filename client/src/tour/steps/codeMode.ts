import type { TourDefinition } from '../types';

/**
 * The Code mode tour, shown the first time the desktop Code view is on
 * screen. Steps 1 to 5 drop out when their control is not rendered (chat
 * collapsed, Changes rail hidden, no Finalize for the session); the browser
 * step points at Open browser and shows only while the session's preview
 * runs, because the editor's Browser tab is not part of this page. The
 * editor step always shows.
 */
export const CODE_MODE_TOUR: TourDefinition = {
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
    },
  ],
};

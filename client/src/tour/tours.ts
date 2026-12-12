import { CODE_MODE_TOUR } from './steps/codeMode';
import type { TourDefinition } from './types';

/**
 * The main app tour. Part `a` needs nothing; part `b` points at a project's
 * controls, so a user with no project sees `a` first and `b` the first time a
 * project is open (on its chat view, see `mainTourCanStart`).
 */
export const MAIN_TOUR: TourDefinition = {
  id: 'main',
  version: 1,
  parts: [{ id: 'a' }, { id: 'b', requires: 'hasProject' }],
  steps: [
    {
      id: 'welcome',
      part: 'a',
      title: 'Welcome to Agent Hub',
      body: 'Agent Hub runs AI coding agents on your projects. 60-second tour.',
    },
    {
      id: 'projects',
      part: 'a',
      anchor: 'project-switcher',
      whenMissing: 'center',
      title: 'Projects',
      body: 'Your projects. Each has its own agents, board and wiki. Open a folder or add a repo here.',
    },
    {
      id: 'new-session',
      part: 'b',
      anchor: 'new-session',
      whenMissing: 'center',
      title: 'Sessions',
      body: 'Start here. A session is one conversation with an agent, in its own branch.',
    },
    {
      id: 'composer',
      part: 'b',
      anchor: 'chat-composer',
      whenMissing: 'center',
      title: 'Chat',
      body: 'Describe what you want. The agent edits code, runs tests and commits as it goes.',
    },
    {
      id: 'finalize',
      part: 'b',
      anchor: 'session-automation',
      whenMissing: 'center',
      title: 'Finalize',
      body: "When it's done, Finalize reviews, runs CI and opens the PR. You pick how far it goes automatically.",
    },
    {
      id: 'board',
      part: 'b',
      anchor: 'board-nav',
      whenMissing: 'center',
      title: 'Board',
      body: 'Bigger work goes on the board as cards and epics. Agents can pick cards up on their own.',
    },
    {
      id: 'connections',
      part: 'b',
      anchor: 'settings',
      whenMissing: 'center',
      title: 'Settings > Account',
      body: 'Connect Google, GitHub, 1Password and, on a Mac, Notes, Calendar and Mail so agents can use them.',
    },
    {
      id: 'done',
      part: 'a',
      title: "You're set",
      body: 'Replay this any time from the help menu: press ? and choose Replay tour.',
      desktopBody: 'Replay this any time from Help > Replay Tour.',
    },
  ],
};

export const TOURS: Record<string, TourDefinition> = {
  [MAIN_TOUR.id]: MAIN_TOUR,
  [CODE_MODE_TOUR.id]: CODE_MODE_TOUR,
};

export function getTour(tourId: string): TourDefinition | null {
  return TOURS[tourId] ?? null;
}

/** The tour for the surface on screen: what Replay tour runs when it names none. */
export function surfaceTourId({ codeOnScreen }: { codeOnScreen: boolean }): string {
  return codeOnScreen ? CODE_MODE_TOUR.id : MAIN_TOUR.id;
}

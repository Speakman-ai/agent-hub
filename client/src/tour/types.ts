/** Flags the app passes in when deciding which parts of a tour can run now. */
export type TourContext = Record<string, boolean>;

export interface TourStepAction {
  label: string;
  run: () => void;
  /** Move to the next step (or finish) after `run`. Default true. */
  advance?: boolean;
}

export interface TourStep {
  id: string;
  /** `data-tour` value of the element to highlight. Absent: a centered card. */
  anchor?: string;
  title: string;
  body: string;
  /** Replaces `body` in the desktop app. */
  desktopBody?: string;
  /** Id of the tour part this step belongs to. */
  part: string;
  /**
   * What to do when the anchor is not on screen when the tour starts: drop
   * the step (`skip`, the default) or show it as a centered card (`center`).
   */
  whenMissing?: 'skip' | 'center';
  /** Extra button on this step's card. */
  action?: TourStepAction;
}

export interface TourPart {
  id: string;
  /** A `TourContext` flag that must be true for this part to auto-start. */
  requires?: string;
}

export interface TourDefinition {
  id: string;
  /** Bump to show the tour again to everyone who finished or dismissed it. */
  version: number;
  parts: TourPart[];
  steps: TourStep[];
}

export type TourStatus = 'completed' | 'dismissed';

/** What the server keeps per user and tour (`GET /api/me/tours`). */
export interface StoredTourState {
  tourId: string;
  status: TourStatus;
  version: number;
  completedParts: string[];
}

/** How a run ended. `aborted` means the app stopped it; nothing is stored. */
export type TourOutcome = 'completed' | 'dismissed' | 'aborted';

/** Editor commands target the normal session chat, board, epic and wiki. */
export const PANEL_TABS = ['chat', 'board', 'epic', 'wiki'] as const;
export type PanelTab = (typeof PANEL_TABS)[number];

/** A Finalize step log the Chat tab opens on. Step indexes start at 1. */
export interface PanelLogTarget {
  runId: string;
  stepIndex: number;
  /** What the log viewer is titled with (the job name); null for the step number. */
  name: string | null;
}

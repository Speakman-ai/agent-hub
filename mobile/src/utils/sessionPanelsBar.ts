export type SessionPanelKey =
  | 'timeline'
  | 'artifacts'
  | 'terminal'
  | 'browser'
  | 'preview'
  | 'context'
  | 'sidebar';

export interface SessionPanelChip {
  key: SessionPanelKey;
  label: string;
  open: boolean;
  disabled: boolean;
}

export interface SessionPanelsBarInput {
  simple: boolean;
  consult: boolean;
  hubSession: boolean;
  terminalElsewhere: string | null | false | undefined;
  open: Partial<Record<SessionPanelKey, boolean>>;
}

/**
 * Chips for the panel bar above the composer. It shows only while a panel is
 * open, so the panels stay one tap away from the thumb once the stack above
 * the chat grows. Availability matches the Actions menu.
 */
export function sessionPanelsBarChips(input: SessionPanelsBarInput): SessionPanelChip[] {
  const { simple, consult, hubSession, terminalElsewhere, open } = input;
  if (hubSession && !simple) return [];
  const available: Array<[SessionPanelKey, string, boolean]> = [
    ['timeline', 'Timeline', !simple],
    ['artifacts', 'Artifacts', simple],
    ['terminal', 'Terminal', !simple && !consult && !hubSession],
    ['browser', 'Browser', true],
    ['preview', 'Preview', !simple],
    ['context', 'Context', true],
    ['sidebar', 'SideBar', true],
  ];
  const chips = available
    .filter(([, , shown]) => shown)
    .map(([key, label]) => ({
      key,
      label,
      open: !!open[key] && !(key === 'terminal' && terminalElsewhere),
      disabled: key === 'terminal' && !!terminalElsewhere,
    }));
  // The SideBar is a full-screen sheet, so it never counts as an open panel here.
  return chips.some((c) => c.open && c.key !== 'sidebar') ? chips : [];
}

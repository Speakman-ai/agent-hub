import {
  SESSION_FORWARD_MODES,
  initialSessionForwardMode,
  type SessionForwardMode,
} from './extractForwardBlocks.js';

/**
 * The ship level an Orchestrate chat's Default build resolves to for one
 * card. A workflow target only takes consult, so it resolves to consult there.
 */
export function orchestrateLaunchMode(
  allowed: readonly SessionForwardMode[],
  railMode: SessionForwardMode,
): SessionForwardMode {
  return initialSessionForwardMode(allowed, railMode === 'consult' ? 'manual' : railMode);
}

/**
 * The level a forward card starts at without a choice on the card: an epic
 * worker takes its epic's level, any other card the chat's Default build.
 */
export function autoStartForwardMode(
  allowed: readonly SessionForwardMode[],
  railMode: SessionForwardMode,
  epicMode: SessionForwardMode | null | undefined,
): SessionForwardMode {
  if (epicMode) return initialSessionForwardMode(allowed, epicMode);
  return orchestrateLaunchMode(allowed, railMode);
}

/**
 * The mode a forward card's dropdown shows and a press dispatches. A choice
 * made on the card wins. Otherwise a card for an epic's kanban card takes the
 * epic's level, an Orchestrate chat's Default build applies (the same level
 * Auto start would use), and any other chat keeps the agent's suggestion.
 */
export function forwardCardMode(args: {
  allowed: readonly SessionForwardMode[];
  chosen: SessionForwardMode | null;
  suggested: SessionForwardMode;
  orchestrating: boolean;
  railMode: SessionForwardMode;
  epicMode?: SessionForwardMode | null;
}): SessionForwardMode {
  const { allowed, chosen, suggested, orchestrating, railMode, epicMode } = args;
  if (chosen) return initialSessionForwardMode(allowed, chosen);
  if (epicMode) return initialSessionForwardMode(allowed, epicMode);
  if (orchestrating) return orchestrateLaunchMode(allowed, railMode);
  return initialSessionForwardMode(allowed, suggested);
}

/** Countdown copy: "Auto Merge (from epic)" for an epic worker. */
export function autoStartModeLabel(
  label: string,
  epicMode: SessionForwardMode | null | undefined,
): string {
  return epicMode ? `${label} (from epic)` : label;
}

/**
 * The mode to remember for a card after dispatch. The server reports the mode
 * the session actually started with, which differs from the request when
 * another tab or device started the card first. Only a server that predates
 * that field leaves the requested mode as the answer.
 */
export function startedForwardMode(
  reported: string | null | undefined,
  requested: SessionForwardMode,
): SessionForwardMode {
  return typeof reported === 'string' &&
    (SESSION_FORWARD_MODES as readonly string[]).includes(reported)
    ? (reported as SessionForwardMode)
    : requested;
}

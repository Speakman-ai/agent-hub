/**
 * Where a Session forward card starts its session: on this computer (a
 * desktop-run session on the person's own machine) or in the cloud. Web,
 * mobile and Electron render the same choice from this.
 *
 * This computer is offered only in the desktop app, on a machine that has a
 * folder linked to the target project (the app connects its runner only when
 * local sessions are allowed for the Hub), and never for an epic card's
 * worker: that runs where the epic's run target says (the cloud or the epic
 * starter's machine), shown as `EPIC_CARD_TARGET_LABEL`. Everywhere else the
 * card shows one place: the server that serves the page. That is Cloud on a
 * Hub, and This computer on the desktop app's own local server, where the
 * session starts on the person's machine (see `sessionForwardTargetLabel`).
 */
export type SessionForwardTarget = 'this-computer' | 'cloud';

export const SESSION_FORWARD_TARGET_LABELS: Record<SessionForwardTarget, string> = {
  'this-computer': 'This computer',
  cloud: 'Cloud',
};

/**
 * The name of a target as the card shows it. `localServer` is whether the page
 * is served by the desktop app's local server (`AGENT_HUB_MODE=local`): there
 * the no-runner target starts on that server, which is this computer.
 */
export function sessionForwardTargetLabel(
  target: SessionForwardTarget,
  localServer = false,
): string {
  return SESSION_FORWARD_TARGET_LABELS[localServer ? 'this-computer' : target];
}

/** "Runs on" for an epic card's worker before the epic's target is known. */
export const EPIC_CARD_TARGET_LABEL = "The epic's run target";

/** Where an epic runs its workers, as the forward card names it. */
export type EpicForwardRunTarget =
  | { kind: 'cloud' }
  | { kind: 'local' }
  | { kind: 'desktop'; machineId: string; machineName: string | null };

/**
 * The "Runs on" text when the card offers no choice. A forward for an epic
 * card names the epic's target: Cloud or the machine, marked as the epic's.
 */
export function sessionForwardTargetText(
  target: SessionForwardTarget,
  cardId: string | null | undefined,
  epicTarget?: EpicForwardRunTarget | null,
  localServer = false,
): string {
  if (!cardId) return sessionForwardTargetLabel(target, localServer);
  if (!epicTarget) return EPIC_CARD_TARGET_LABEL;
  const place =
    epicTarget.kind === 'desktop'
      ? epicTarget.machineName?.trim() || epicTarget.machineId
      : epicTarget.kind === 'local'
        ? SESSION_FORWARD_TARGET_LABELS['this-computer']
        : SESSION_FORWARD_TARGET_LABELS.cloud;
  return `${place} (epic's target)`;
}

export interface SessionForwardTargetInput {
  /** This page's desktop machine id; null outside the desktop app. */
  machineId: string | null;
  /** The machine has a folder linked to the target project; null while unknown. */
  projectLinked: boolean | null;
  /** The machine the forwarding session runs on, or null when it runs in the cloud. */
  sourceMachineId: string | null;
  /** The forward names a kanban card (an epic manager starting a worker). */
  cardId?: string | null;
}

export interface SessionForwardTargetChoice {
  options: SessionForwardTarget[];
  /** The same place the forwarding session runs, when that place is offered. */
  defaultTarget: SessionForwardTarget;
}

export function sessionForwardTargets(
  input: SessionForwardTargetInput,
): SessionForwardTargetChoice {
  const local = !!input.machineId && input.projectLinked === true && !input.cardId;
  if (!local) return { options: ['cloud'], defaultTarget: 'cloud' };
  const runsHere = !!input.sourceMachineId && input.sourceMachineId === input.machineId;
  return {
    options: ['this-computer', 'cloud'],
    defaultTarget: runsHere ? 'this-computer' : 'cloud',
  };
}

/** The dispatch body's `runner` for a target, or undefined for the cloud. */
export function sessionForwardRunner(
  target: SessionForwardTarget,
  machineId: string | null,
): { kind: 'desktop'; machineId: string } | undefined {
  return target === 'this-computer' && machineId ? { kind: 'desktop', machineId } : undefined;
}

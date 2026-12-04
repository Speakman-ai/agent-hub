/**
 * Where a Session forward card starts its session: on this computer (a
 * desktop-run session on the person's own machine) or in the cloud. Web,
 * mobile and Electron render the same choice from this.
 *
 * This computer is offered only in the desktop app, on a machine that has a
 * folder linked to the target project (the app connects its runner only when
 * local sessions are allowed for the Hub), and never for an epic card's
 * worker, which starts in the cloud. Everywhere else the card shows Cloud only.
 */
export type SessionForwardTarget = 'this-computer' | 'cloud';

export const SESSION_FORWARD_TARGET_LABELS: Record<SessionForwardTarget, string> = {
  'this-computer': 'This computer',
  cloud: 'Cloud',
};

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

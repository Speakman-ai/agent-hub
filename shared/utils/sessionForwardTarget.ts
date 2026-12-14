import { hubAgentBaseId, linkedAgentPairs } from './sessionRunSections';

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
  linked = false,
): string {
  if (linked)
    return target === 'cloud' ? LINKED_HUB_TARGET_LABEL : SESSION_FORWARD_TARGET_LABELS[target];
  return SESSION_FORWARD_TARGET_LABELS[localServer ? 'this-computer' : target];
}

/** The cloud target's name in a linked desktop project, as its sidebar section reads. */
export const LINKED_HUB_TARGET_LABEL = 'Hub';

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
  linked = false,
): string {
  if (!cardId) return sessionForwardTargetLabel(target, localServer, linked);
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
  /**
   * The desktop app's window on a project linked to a Hub: the agent of each
   * place (`linkedForwardAgents`), and where the forwarding chat runs. Null
   * everywhere else.
   */
  linked?: (LinkedForwardAgents & { sourcePlace: 'hub' | 'local' | null }) | null;
}

export interface SessionForwardTargetChoice {
  options: SessionForwardTarget[];
  /** The same place the forwarding session runs, when that place is offered. */
  defaultTarget: SessionForwardTarget;
  /**
   * Set when no place can start the card (a linked desktop project whose
   * chat's server has no agent for it): why, for the card to show while its
   * start stays off. `options` is then empty.
   */
  unavailable?: string;
}

export function sessionForwardTargets(
  input: SessionForwardTargetInput,
): SessionForwardTargetChoice {
  // A linked desktop project offers the places its chat's server can start
  // the card in (`linkedForwardStart`): a Hub chat Hub and This computer, a
  // Local chat This computer only.
  // Never the generic places below: the desktop gateway keeps the card on its
  // chat's server, which can start it nowhere else.
  const linked = input.cardId ? null : input.linked;
  if (linked) {
    const options = (['cloud', 'this-computer'] as const).filter(
      (target) => linkedForwardStart(linked, target, input.machineId) !== null,
    );
    if (options.length) return { options: [...options], defaultTarget: options[0] };
    const fromLocal = linked.sourcePlace === 'local';
    return {
      options: [],
      defaultTarget: fromLocal ? 'this-computer' : 'cloud',
      unavailable: fromLocal
        ? "This chat runs on this computer, and this project has no local agent for the card's Hub agent. Forward it from a Hub chat to start it on the Hub."
        : "The card's agent is not on this project's Hub, so nothing can start it.",
    };
  }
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

export interface LinkedForwardAgents {
  /** The Hub agent (`hub~<hub>~<agent>`) a Hub forward starts with, or null. */
  hubAgentId: string | null;
  /** The project's own agent a forward on this computer starts with, or null. */
  localAgentId: string | null;
}

/**
 * The agent a forward starts with in each place of a linked desktop project,
 * paired the way its sidebar pairs a Hub agent row with a local agent
 * (`linkedAgentPairs`: the same id, else the one Hub dev with the one local
 * dev). `agentId` may name either side of a pair.
 */
export function linkedForwardAgents(
  agentId: string,
  agents: ReadonlyArray<{
    id: string;
    local?: boolean | null;
    role?: string | null;
    active?: boolean | null;
  }>,
): LinkedForwardAgents {
  const pairs = linkedAgentPairs(agents);
  if (hubAgentBaseId(agentId)) {
    return {
      hubAgentId: agents.some((a) => a.id === agentId && !a.local) ? agentId : null,
      localAgentId: pairs.get(agentId) ?? null,
    };
  }
  const own = agents.some((a) => a.local && a.id === agentId);
  const hub = [...pairs].find(([, local]) => local === agentId)?.[0] ?? null;
  return { hubAgentId: hub, localAgentId: own ? agentId : null };
}

/**
 * How a linked desktop project's card starts in the picked place. Only the
 * chat's own server starts it (the desktop gateway sends the card there), so
 * the card has one dispatch key and one Auto start countdown:
 *
 * - from a Hub chat, Hub is the Hub agent, and This computer is the Hub agent
 *   run by this machine's runner (a Hub session this computer runs);
 * - from a Local chat, This computer is the project's own agent. Hub is not
 *   offered: this computer's server cannot start a card on the Hub with the
 *   Hub keeping the card's only dispatch key.
 *
 * Null when the place cannot be offered.
 */
export function linkedForwardStart(
  linked: LinkedForwardAgents & { sourcePlace: 'hub' | 'local' | null },
  target: SessionForwardTarget,
  machineId: string | null,
): { agentId: string; runner?: { kind: 'desktop'; machineId: string } } | null {
  if (linked.sourcePlace === 'local') {
    return target === 'this-computer' && linked.localAgentId
      ? { agentId: linked.localAgentId }
      : null;
  }
  if (target === 'cloud') return linked.hubAgentId ? { agentId: linked.hubAgentId } : null;
  if (!linked.hubAgentId || !machineId) return null;
  return { agentId: linked.hubAgentId, runner: { kind: 'desktop', machineId } };
}

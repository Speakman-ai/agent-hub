/**
 * Where an epic's worker sessions run, as the epic page and cards show it on
 * web and mobile. The server stores the target on the epic
 * (`run_target_machine_id` / `run_target_machine_name`) and writes the wait
 * reasons (`run_target_wait` on the epic, `machine_wait` on a card).
 */
import { OTHER_PERSONS_COMPUTER } from './desktopRunSession';

export interface EpicRunTargetFields {
  run_target_machine_id?: string | null;
  run_target_machine_name?: string | null;
  run_target_wait?: string | null;
  /** The target is another person's machine; the Hub withholds its id and name. */
  run_target_other_person?: boolean | null;
}

/** "Workers run on <machine>" for an epic with a machine target, else null (cloud). */
export function epicRunTargetLabel(epic: EpicRunTargetFields | null | undefined): string | null {
  if (epic?.run_target_other_person) return `Workers run on ${OTHER_PERSONS_COMPUTER}`;
  const id = epic?.run_target_machine_id?.trim();
  if (!id) return null;
  return `Workers run on ${epic?.run_target_machine_name?.trim() || id}`;
}

/** Why dispatch to the epic's machine waits right now, or null. */
export function epicRunTargetWait(epic: EpicRunTargetFields | null | undefined): string | null {
  return epic?.run_target_wait?.trim() || null;
}

/**
 * Why a card waits on its epic's machine, or null. Hidden once the card is
 * Done or Cancelled: the reason no longer applies.
 */
export function cardMachineWait(
  card: { machine_wait?: string | null } | null | undefined,
  columnName?: string | null,
): string | null {
  const wait = card?.machine_wait?.trim();
  if (!wait) return null;
  const column = columnName?.trim().toLowerCase() ?? '';
  if (column === 'done' || column === 'cancelled' || column === 'canceled') return null;
  return wait;
}

export interface EpicRunTargetMachine {
  machineId: string;
  machineName: string;
  online: boolean;
  linked: boolean | null;
}

/** One option label in the run target picker. */
export function runTargetMachineOptionLabel(machine: EpicRunTargetMachine): string {
  if (!machine.online) return `${machine.machineName} (offline)`;
  if (machine.linked === false) return `${machine.machineName} (project not linked)`;
  return machine.machineName;
}

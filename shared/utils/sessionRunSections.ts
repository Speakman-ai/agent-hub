import {
  desktopRunOfflineReason,
  isOtherPersonsMachine,
  type DesktopRunSessionFields,
} from './desktopRunSession';

export interface SectionSession extends DesktopRunSessionFields {
  id: string;
}
export interface SectionRunner {
  machineId: string;
  machineName: string;
  linked: boolean;
}
export interface SectionCreateOptions {
  runner?: { kind: 'desktop'; machineId: string };
}
export interface SessionRunSection<S = SectionSession> {
  key: string;
  label: string;
  sessions: S[];
  createOptions: SectionCreateOptions;
  blockedReason: string | null;
}

/** One assignment for web, desktop and mobile. Input order within each section is preserved. */
export function sessionRunSections<S extends SectionSession>({
  sessions = [],
  runners = [],
  localOnly = false,
  clientMachineId = null,
  runnerError = null,
}: {
  sessions?: S[];
  runners?: SectionRunner[];
  localOnly?: boolean;
  clientMachineId?: string | null;
  runnerError?: string | null;
}): SessionRunSection<S>[] {
  if (localOnly) {
    return [{ key: 'local', label: 'Local', sessions, createOptions: {}, blockedReason: null }];
  }
  const cloud: SessionRunSection<S> = {
    key: 'cloud',
    label: 'Cloud',
    sessions: [],
    createOptions: {},
    blockedReason: null,
  };
  const machines = new Map<string, SessionRunSection<S>>();
  const machine = (id: string, name?: string | null) => {
    const existing = machines.get(id);
    if (existing) return existing;
    const runner = runners.find((r) => r.machineId === id);
    const label = runner?.machineName || name || (id === clientMachineId ? 'this machine' : id);
    const section: SessionRunSection<S> = {
      key: `machine:${id}`,
      label: id === clientMachineId ? 'Local this machine' : label,
      sessions: [],
      createOptions: { runner: { kind: 'desktop', machineId: id } },
      blockedReason:
        runnerError ||
        (!runner
          ? `Offline: ${label} is not connected`
          : !runner.linked
            ? `${label} has no folder linked to this project. Link one in the desktop app first.`
            : null),
    };
    machines.set(id, section);
    return section;
  };
  if (clientMachineId) machine(clientMachineId);
  for (const runner of runners) machine(runner.machineId, runner.machineName);
  // Machine sections are the viewer's own machines only. The Hub withholds
  // another person's machine (no id, `*_other_person` set), so whatever runs
  // there is listed under Cloud and never adds a section.
  for (const session of sessions) {
    const mine =
      session.runner_kind === 'desktop' &&
      !!session.runner_machine_id &&
      !isOtherPersonsMachine(session);
    const section = mine ? machine(session.runner_machine_id!, session.runner_machine_name) : cloud;
    section.sessions.push(session);
    if (mine && !runnerError && !runners.some((r) => r.machineId === session.runner_machine_id)) {
      section.blockedReason = desktopRunOfflineReason(session) || section.blockedReason;
    }
  }
  return [cloud, ...machines.values()];
}

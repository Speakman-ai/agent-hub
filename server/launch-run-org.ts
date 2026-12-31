/**
 * A launch belongs to one organization, and another can become active while a step waits
 * for git. The runner keeps the launch's own database over every await (`stayInOrg`). The
 * project list, the agents and the chats are those of the active organization though, so
 * nothing may be started or stored in them after a switch.
 */
import { currentDbHandle } from './db.js';
import { outsideOrg } from './org-context.js';
import type { Project } from './types.js';

/** The step was left as it was. The next look finds what is stored and goes on. */
export class LaunchInterrupted extends Error {}

/** Whether the launch's organization is the active one, and the project still the one it began with. */
export const launchIsHere = (
  deps: { findProject: (id: string) => Project | null | undefined },
  project: Project,
): boolean =>
  outsideOrg(currentDbHandle).db === currentDbHandle().db &&
  // Loaded again meanwhile, so that a change of the old one would be lost.
  deps.findProject(project.id) === project;

/** Ask after every await, in the same step as what is done next. */
export function assertLaunchIsHere(ctx: {
  deps: { findProject: (id: string) => Project | null | undefined };
  project: Project;
}): void {
  if (!launchIsHere(ctx.deps, ctx.project)) {
    throw new LaunchInterrupted('another organization or project list became active');
  }
}

/**
 * Start what goes on by itself, such as a chat turn or a timer, outside the pinned
 * organization, as any other caller does. Only right after {@link assertLaunchIsHere}.
 */
export const startOutside = outsideOrg;

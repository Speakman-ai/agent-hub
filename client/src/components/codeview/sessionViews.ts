import type { codeModeAvailable } from '../../utils/codeMode';
import {
  repositoryTabs,
  type ProjectDestinationProject,
  type ProjectView,
  type RepositoryTab,
} from '@shared/utils/projectDestinations';
import type { MainViewTarget } from './codeViewModel';

/** Wiki stays a session view so editor links into it keep the session's place. */
export type SessionView = 'chat' | 'code' | 'board' | 'epics' | 'wiki';

/** Session views shown as a project page rather than on the session page. */
export type SessionPageView = 'board' | 'epics' | 'wiki';

export function isSessionPageView(view: unknown): view is SessionPageView {
  return view === 'board' || view === 'epics' || view === 'wiki';
}
export type { ProjectView } from '@shared/utils/projectDestinations';

/** Route of the Code view with no session selected: the project's pick-a-session page. */
export function codePickView(projectId: string): string {
  return `code:${projectId}`;
}

export function isCodePickRoute(currentView: string): boolean {
  return currentView.startsWith('code:');
}

export function sessionViewTarget(view: SessionView, projectId: string): MainViewTarget {
  if (view === 'board') return { view: `kanban:${projectId}` };
  if (view === 'epics') return { view: `epics:${projectId}` };
  if (view === 'wiki') return { view: 'wiki', wikiProjectId: projectId, wikiSlug: null };
  return { view: 'chat' };
}

export function sessionViewForTarget(
  target: MainViewTarget,
  projectId: string,
): SessionView | null {
  if (target.view === `kanban:${projectId}`) return 'board';
  if (target.view === `epics:${projectId}`) return 'epics';
  if (target.view === 'wiki' && target.wikiProjectId === projectId) return 'wiki';
  return null;
}

export function isBoardRoute(currentView: string, projectId: string | null): boolean {
  return !!projectId && currentView === `kanban:${projectId}`;
}

/** Epics covers the project's epic list and each epic's page. */
export function isEpicsRoute(currentView: string, projectId: string | null): boolean {
  if (!projectId) return false;
  return currentView === `epics:${projectId}` || currentView.startsWith(`epic:${projectId}:`);
}

/** Web route of each Repository tab: `scoped` views carry the project in separate state. */
export function repositoryTabRoute(
  tab: RepositoryTab,
  projectId: string,
): { view: string; scoped: boolean } {
  if (tab === 'code') return { view: `repo:${projectId}`, scoped: false };
  return { view: tab, scoped: true };
}

/** Where Repository in the top bar lands: the project's first tab, or null with none. */
export function repositoryLandingRoute(
  project: ProjectDestinationProject | null | undefined,
  projectId: string,
): { view: string; scoped: boolean } | null {
  const [first] = repositoryTabs(project);
  return first ? repositoryTabRoute(first, projectId) : null;
}

/** Repository covers its Code, Pull requests and Deployments tabs. */
export function isRepositoryRoute(
  currentView: string,
  projectId: string | null,
  scopedProjectIds: { pulls?: string | null; deployments?: string | null } = {},
): boolean {
  if (!projectId) return false;
  if (currentView === `repo:${projectId}`) return true;
  if (currentView === 'pulls') return scopedProjectIds.pulls === projectId;
  if (currentView === 'deployments') return scopedProjectIds.deployments === projectId;
  return false;
}

/**
 * Which of Chat, Code, Board or Repository the top bar marks for the current
 * route. Null for any other page (epics, wiki, settings, …), where none of
 * them is on screen.
 */
export function projectViewForRoute({
  currentView,
  projectId,
  hasSession,
  sessionView,
  scopedProjectIds,
}: {
  currentView: string;
  projectId: string | null;
  hasSession: boolean;
  sessionView: SessionView;
  scopedProjectIds?: { pulls?: string | null; deployments?: string | null };
}): ProjectView | null {
  if (currentView === 'chat') return hasSession && sessionView === 'code' ? 'code' : 'chat';
  if (projectId && currentView === codePickView(projectId)) return 'code';
  if (isBoardRoute(currentView, projectId)) return 'board';
  if (isRepositoryRoute(currentView, projectId, scopedProjectIds)) return 'repo';
  return null;
}

/**
 * How Code shows the session: `editor` is the desktop app's code-server over
 * the workbench; `changes` is the diff viewer and light editor built on the
 * session file API, which serves every session the Hub can reach: its own
 * worktrees and, through the desktop runner, a session's folder on the
 * machine that runs it.
 */
export type CodeViewKind = 'editor' | 'changes';

/**
 * The editor when this window hosts the session, otherwise the diff viewer:
 * a desktop-run session on another machine, or a desktop app too old to host
 * the editor, still reads and edits its files through the Hub. Code is only
 * unavailable without a session.
 */
export function sessionCodeViewChoice(
  session: Parameters<typeof codeModeAvailable>[0],
  offered: boolean,
): { codeOffered: boolean; codeDisabledReason: string | null; codeKind: CodeViewKind | null } {
  const codeKind: CodeViewKind | null = offered ? 'editor' : session?.id ? 'changes' : null;
  return { codeOffered: codeKind !== null, codeDisabledReason: null, codeKind };
}

import { codeModeAvailable, codeModeElsewhereReason } from '../../utils/codeMode';
import type { ProjectView } from '@shared/utils/projectDestinations';
import type { MainViewTarget } from './codeViewModel';

/** Wiki stays a session view so editor links into it keep the session's place. */
export type SessionView = 'chat' | 'code' | 'board' | 'wiki';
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
  if (view === 'wiki') return { view: 'wiki', wikiProjectId: projectId, wikiSlug: null };
  return { view: 'chat' };
}

export function sessionViewForTarget(
  target: MainViewTarget,
  projectId: string,
): SessionView | null {
  if (target.view === `kanban:${projectId}`) return 'board';
  if (target.view === 'wiki' && target.wikiProjectId === projectId) return 'wiki';
  return null;
}

/** Board covers the project's kanban and its epics. */
export function isBoardRoute(currentView: string, projectId: string | null): boolean {
  if (!projectId) return false;
  return (
    currentView === `kanban:${projectId}` ||
    currentView === `epics:${projectId}` ||
    currentView.startsWith(`epic:${projectId}:`)
  );
}

/**
 * Which of Chat, Code or Board the top bar marks for the current route. Null
 * for a page reached from More (wiki, settings, …), where none of the three is
 * on screen.
 */
export function projectViewForRoute({
  currentView,
  projectId,
  hasSession,
  sessionView,
}: {
  currentView: string;
  projectId: string | null;
  hasSession: boolean;
  sessionView: SessionView;
}): ProjectView | null {
  if (currentView === 'chat') return hasSession && sessionView === 'code' ? 'code' : 'chat';
  if (projectId && currentView === codePickView(projectId)) return 'code';
  if (isBoardRoute(currentView, projectId)) return 'board';
  return null;
}

/**
 * How Code shows the session: `editor` is the desktop app's code-server over
 * the workbench; `changes` is the diff-first viewer built on the session
 * changes API, which works for any session the Hub can read (web, cloud
 * sessions in the desktop app).
 */
export type CodeViewKind = 'editor' | 'changes';

/** An old preload may open separate Code windows but cannot host a Code view. */
export function sessionCodeViewChoice(
  session: Parameters<typeof codeModeAvailable>[0],
  offered: boolean,
): { codeOffered: boolean; codeDisabledReason: string | null; codeKind: CodeViewKind | null } {
  const codeDisabledReason =
    codeModeElsewhereReason(session) ||
    (!offered && codeModeAvailable(session)
      ? 'Update the desktop app to use the Code view in this window.'
      : null);
  const codeKind: CodeViewKind | null = offered
    ? 'editor'
    : codeDisabledReason || !session?.id
      ? null
      : 'changes';
  return { codeOffered: codeKind !== null, codeDisabledReason, codeKind };
}

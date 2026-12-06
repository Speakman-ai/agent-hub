import { codeModeAvailable, codeModeElsewhereReason } from '../../utils/codeMode';
import type { MainViewTarget } from './codeViewModel';

export type SessionView = 'chat' | 'code' | 'board' | 'wiki';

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

/** An old preload may open separate Code windows but cannot host a Code view. */
export function sessionCodeViewChoice(
  session: Parameters<typeof codeModeAvailable>[0],
  offered: boolean,
) {
  return {
    codeOffered: offered,
    codeDisabledReason:
      codeModeElsewhereReason(session) ||
      (!offered && codeModeAvailable(session)
        ? 'Update the desktop app to use the Code view in this window.'
        : null),
  };
}

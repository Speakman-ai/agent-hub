import { describe, expect, it } from 'vitest';
import { projectDestinationGroups, webDestinationView } from '@shared/utils/projectDestinations';
import { codePickView } from '../components/codeview/sessionViews';
import { SCOPED_PROJECT_VIEWS, projectIdFromRoute, scopedProjectId } from './routeProject';

const everything = {
  gitHost: 'agenthub',
  githubRepo: 'acme/a',
  awsEnabled: true,
  infraEnabled: true,
  autonomy: { enabled: true },
  agents: [{ role: 'reviewer' }],
};

describe('route project', () => {
  // The top bar shows the route's project: a page that loses it would make
  // the bar fall back to the active agent's project.
  it.each(projectDestinationGroups(everything).flatMap((g) => g.entries))(
    'resolves $label back to its project',
    (entry) => {
      const view = webDestinationView(entry, 'p9');
      const ids = Object.fromEntries(SCOPED_PROJECT_VIEWS.map((v) => [v, 'p9'])) as any;
      expect(projectIdFromRoute(view) ?? scopedProjectId(view, ids)).toBe('p9');
    },
  );

  it('resolves the Code picker and epic detail, and nothing for project-less views', () => {
    expect(projectIdFromRoute(codePickView('p9'))).toBe('p9');
    expect(projectIdFromRoute('epic:p9:e1')).toBe('p9');
    expect(projectIdFromRoute('project-settings:p9:git')).toBe('p9');
    expect(projectIdFromRoute('logs:p9:sources')).toBe('p9');
    for (const view of ['chat', 'hub', 'settings', 'settings:remote-hubs', 'wiki', 'kanban:'])
      expect(projectIdFromRoute(view)).toBeNull();
  });

  it('reads a scoped project only for its own view', () => {
    const ids = Object.fromEntries(SCOPED_PROJECT_VIEWS.map((v) => [v, null])) as any;
    expect(scopedProjectId('wiki', { ...ids, wiki: 'p1' })).toBe('p1');
    expect(scopedProjectId('chat', { ...ids, wiki: 'p1' })).toBeNull();
  });
});

import { describe, expect, it } from 'vitest';
import {
  projectDestinationGroups,
  projectViewForScreen,
  webDestinationActive,
  webDestinationView,
  type ProjectDestination,
} from './projectDestinations';

const keys = (project: any, opts?: { omit?: string[] }) =>
  projectDestinationGroups(project, undefined, opts).flatMap((g) => g.entries.map((e) => e.key));
const entry = (project: any, key: string) =>
  projectDestinationGroups(project)
    .flatMap((g) => g.entries)
    .find((e) => e.key === key) as ProjectDestination;

describe('projectDestinationGroups', () => {
  it('lists every page a hosted dev project had in the sidebar', () => {
    expect(
      keys({
        gitHost: 'agenthub',
        awsEnabled: true,
        infraEnabled: true,
        agents: [{ role: 'reviewer' }],
      }),
    ).toEqual([
      'repo',
      'pulls',
      'deployments',
      'board',
      'epics',
      'qa',
      'stats',
      'notes',
      'support',
      'logs',
      'rum',
      'replays',
      'aws',
      'infra',
      'security',
      'reviewer',
      'project-agents',
      'background-agents',
      'skills',
      'wiki',
      'project-settings',
      'runners',
      'dev-server',
    ]);
  });

  it('keeps the workflow project rules', () => {
    expect(keys({ mode: 'workflow', gitHost: 'agenthub' })).toEqual([
      'repo',
      'board',
      'epics',
      'qa',
      'notes',
      'project-agents',
      'background-agents',
      'skills',
      'wiki',
      'project-settings',
    ]);
  });

  it('drops the Board entry for callers that render the view switch', () => {
    expect(keys({}, { omit: ['board'] })).not.toContain('board');
    expect(keys({}, { omit: ['board'] })).toContain('wiki');
  });
});

describe('web routes', () => {
  it('builds prefixed and scoped views', () => {
    expect(webDestinationView(entry({}, 'qa'), 'p1')).toBe('qa:p1');
    expect(webDestinationView(entry({}, 'wiki'), 'p1')).toBe('wiki');
    expect(webDestinationView(entry({}, 'dev-server'), 'p1')).toBe('devserver:p1');
    expect(webDestinationView(entry({}, 'background-agents'), 'p1')).toBe(
      'project-background-agents:p1',
    );
  });

  it('marks the open destination', () => {
    expect(webDestinationActive(entry({}, 'qa'), 'p1', 'qa:p1')).toBe(true);
    expect(webDestinationActive(entry({}, 'qa'), 'p1', 'qa:p2')).toBe(false);
    expect(webDestinationActive(entry({}, 'epics'), 'p1', 'epic:p1:e9')).toBe(true);
    expect(webDestinationActive(entry({}, 'wiki'), 'p1', 'wiki', { wiki: 'p1' })).toBe(true);
    expect(webDestinationActive(entry({}, 'wiki'), 'p1', 'wiki', { wiki: 'p2' })).toBe(false);
  });
});

describe('projectViewForScreen', () => {
  it.each([
    ['Chat', 'chat'],
    ['SessionChanges', 'code'],
    ['Kanban', 'board'],
    ['Epics', 'epics'],
    ['EpicDetail', 'epics'],
    ['Wiki', null],
  ])('%s → %s', (screen, view) => {
    expect(projectViewForScreen(screen)).toBe(view);
  });
});

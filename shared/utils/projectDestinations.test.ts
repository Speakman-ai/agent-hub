import { describe, expect, it } from 'vitest';
import {
  logSourcesView,
  projectDestinationGroups,
  PROJECT_VIEWS,
  REPOSITORY_DESTINATION_KEYS,
  projectViewForScreen,
  repositoryTabs,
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
  it('drops the whole Support group on a local server', () => {
    const project = { gitHost: 'agenthub', awsEnabled: true, infraEnabled: true };
    const groups = projectDestinationGroups(project, [], { local: true }).map((g) => g.key);
    expect(groups).not.toContain('support');
    expect(groups).toEqual(['git', 'planning', 'ai', 'settings']);
    expect(
      projectDestinationGroups({ mode: 'workflow' }, [], { local: true }).map((g) => g.key),
    ).not.toContain('support');
    expect(projectDestinationGroups(project, []).map((g) => g.key)).toContain('support');
  });

  it('keeps Support on a local server for a project linked to a Hub', () => {
    const linked = {
      gitHost: 'agenthub',
      remoteLink: { hubUrl: 'https://hub.example', gateway: true },
    };
    expect(projectDestinationGroups(linked, [], { local: true }).map((g) => g.key)).toContain(
      'support',
    );
    const pending = { remoteLink: { hubUrl: 'https://hub.example', gateway: false } };
    expect(projectDestinationGroups(pending, [], { local: true }).map((g) => g.key)).not.toContain(
      'support',
    );
  });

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
      'signals',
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

  it('has Infrastructure for a self-running project without turning a module on', () => {
    expect(keys({ gitHost: 'agenthub' })).not.toContain('infra');
    expect(keys({ gitHost: 'agenthub', autonomy: { enabled: false } })).toContain('infra');
  });

  it('has Sources only for a project created with the self-running option', () => {
    expect(keys({ gitHost: 'agenthub' })).not.toContain('sources');
    const selfRunning = { gitHost: 'agenthub', autonomy: { enabled: false } };
    expect(webDestinationView(entry(selfRunning, 'sources'), 'p1')).toBe('sources:p1');
    expect(entry(selfRunning, 'sources').screen).toBe('ProjectSources');
  });

  it('has Outreach only for a project created with the self-running option', () => {
    expect(keys({ gitHost: 'agenthub' })).not.toContain('outreach');
    // What was approved still goes out while the option is off.
    const selfRunning = { gitHost: 'agenthub', autonomy: { enabled: false } };
    expect(webDestinationView(entry(selfRunning, 'outreach'), 'p1')).toBe('outreach:p1');
    expect(entry(selfRunning, 'outreach').screen).toBe('Outreach');
  });

  it('has Costs only for a project created with the self-running option', () => {
    expect(keys({ gitHost: 'agenthub' })).not.toContain('costs');
    const selfRunning = { gitHost: 'agenthub', autonomy: { enabled: false } };
    expect(keys(selfRunning)).toContain('costs');
    expect(webDestinationView(entry(selfRunning, 'costs'), 'p1')).toBe('costs:p1');
  });

  it('has Reports only while the self-running option is on', () => {
    expect(keys({ gitHost: 'agenthub' })).not.toContain('reports');
    expect(keys({ gitHost: 'agenthub', autonomy: { enabled: false } })).not.toContain('reports');
    const on = { gitHost: 'agenthub', autonomy: { enabled: true } };
    const reports = entry(on, 'reports');
    expect(webDestinationView(reports, 'p1')).toBe('reports:p1');
    expect(webDestinationActive(reports, 'p1', 'reports:p1:r1')).toBe(true);
    expect(webDestinationActive(reports, 'p1', 'reports:p2')).toBe(false);
  });

  it('has Launch only for a project with a launch', () => {
    expect(keys({ gitHost: 'agenthub' })).not.toContain('launch');
    // Created with the option from a folder, so never launched.
    expect(keys({ gitHost: 'agenthub', autonomy: { enabled: true } })).not.toContain('launch');
    const launched = { gitHost: 'agenthub', autonomy: { enabled: true }, hasLaunch: true };
    expect(webDestinationView(entry(launched, 'launch'), 'p1')).toBe('launch:p1');
    expect(entry(launched, 'launch').screen).toBe('LaunchRun');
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
    expect(webDestinationActive(entry({}, 'logs'), 'p1', logSourcesView('p1'))).toBe(true);
    expect(webDestinationActive(entry({}, 'logs'), 'p1', logSourcesView('p2'))).toBe(false);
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
    ['Repository', 'repo'],
    ['PullRequests', 'repo'],
    ['Deployments', 'repo'],
    ['Epics', null],
    ['Wiki', null],
  ])('%s → %s', (screen, view) => {
    expect(projectViewForScreen(screen)).toBe(view);
  });
});

describe('Repository view', () => {
  it('replaces Epics in the view switch', () => {
    expect(PROJECT_VIEWS.map((v) => v.label)).toEqual(['Chat', 'Code', 'Board', 'Repository']);
  });

  it('leaves no Git group in the sidebar once its pages are omitted', () => {
    const groups = projectDestinationGroups({ gitHost: 'agenthub' }, undefined, {
      omit: ['board', ...REPOSITORY_DESTINATION_KEYS],
    });
    expect(groups.map((g) => g.key)).not.toContain('git');
    expect(groups.flatMap((g) => g.entries.map((e) => e.key))).toContain('epics');
  });

  it('offers the tabs the project has', () => {
    expect(repositoryTabs({ gitHost: 'agenthub' })).toEqual(['code', 'pulls', 'deployments']);
    expect(repositoryTabs({ githubRepo: 'o/r' })).toEqual(['pulls', 'deployments']);
    expect(repositoryTabs({})).toEqual(['deployments']);
    expect(repositoryTabs({ mode: 'workflow', gitHost: 'agenthub' })).toEqual(['code']);
    expect(repositoryTabs({ mode: 'workflow' })).toEqual([]);
  });
});

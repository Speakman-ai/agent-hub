/**
 * Every project page outside the Chat | Code | Board | Epics switch, grouped the way
 * the sidebar (web, desktop) and drawer (mobile) show them:
 *   - Git       Repository, Pulls, Deployments
 *   - Planning  Board, Epics, QA, Stats, Notes
 *   - Support   Customer Issues, Logs, RUM, Replays, AWS, Infrastructure, Security
 *   - AI        Reviewer, Agents, Background Agents, Skills, Wiki
 *   - Settings  Project Configuration, Finalize CI, Previews
 *
 * Board and Epics stay in the list so nothing depends on the switch being
 * present; callers that render the switch drop them with
 * `{ omit: ['board', 'epics'] }`.
 * Git is omitted when it has no items. Support stays even when a workflow
 * project has nothing under it.
 */

export interface ProjectDestinationProject {
  githubRepo?: string | null;
  gitHost?: string | null;
  mode?: string | null;
  awsEnabled?: boolean | null;
  infraEnabled?: boolean | null;
  agents?: Array<{ role?: string | null }> | null;
}

/**
 * How the web app opens a destination. `scoped` routes are a bare view name
 * plus a project argument (`onNavigate('wiki', projectId)`); the rest embed the
 * project in the view (`kanban:<projectId>`).
 */
export interface WebDestinationRoute {
  view: string;
  scoped: boolean;
}

export interface ProjectDestination {
  key: string;
  label: string;
  icon: string;
  /** Mobile stack screen. */
  screen: string;
  web: WebDestinationRoute;
}

export interface ProjectDestinationGroup {
  key: string;
  label: string;
  entries: ProjectDestination[];
}

const prefixed = (view: string): WebDestinationRoute => ({ view, scoped: false });
const scoped = (view: string): WebDestinationRoute => ({ view, scoped: true });

export function isWorkflowProjectMode(project: { mode?: string | null } | null | undefined) {
  return project?.mode === 'workflow';
}

export function projectDestinationGroups(
  project: ProjectDestinationProject | null | undefined,
  agents?: Array<{ role?: string | null }> | null,
  { omit = [] }: { omit?: string[] } = {},
): ProjectDestinationGroup[] {
  const workflow = isWorkflowProjectMode(project);
  const hasRepo = project?.gitHost === 'agenthub';
  const hasPulls = (!!project?.githubRepo || project?.gitHost === 'agenthub') && !workflow;
  const agentList = Array.isArray(agents) ? agents : project?.agents || [];
  const hasReviewer = agentList.some((agent) => agent?.role === 'reviewer');

  const groups: Array<{ key: string; label: string; entries: Array<ProjectDestination | false> }> =
    [
      {
        key: 'git',
        label: 'Git',
        entries: [
          hasRepo && {
            key: 'repo',
            label: 'Repository',
            icon: 'GitBranch',
            screen: 'Repository',
            web: prefixed('repo'),
          },
          hasPulls && {
            key: 'pulls',
            label: 'Pulls',
            icon: 'ListOrdered',
            screen: 'PullRequests',
            web: scoped('pulls'),
          },
          !workflow && {
            key: 'deployments',
            label: 'Deployments',
            icon: 'Cloud',
            screen: 'Deployments',
            web: scoped('deployments'),
          },
        ],
      },
      {
        key: 'planning',
        label: 'Planning',
        entries: [
          {
            key: 'board',
            label: 'Board',
            icon: 'LayoutGrid',
            screen: 'Kanban',
            web: prefixed('kanban'),
          },
          { key: 'epics', label: 'Epics', icon: 'Target', screen: 'Epics', web: prefixed('epics') },
          { key: 'qa', label: 'QA', icon: 'ClipboardCheck', screen: 'Qa', web: prefixed('qa') },
          !workflow && {
            key: 'stats',
            label: 'Stats',
            icon: 'BarChart3',
            screen: 'Stats',
            web: prefixed('stats'),
          },
          {
            key: 'notes',
            label: 'Notes',
            icon: 'StickyNote',
            screen: 'Notes',
            web: scoped('notes'),
          },
        ],
      },
      {
        key: 'support',
        label: 'Support',
        entries: [
          !workflow && {
            key: 'support',
            label: 'Customer Issues',
            icon: 'LifeBuoy',
            screen: 'CustomerSupport',
            web: scoped('support'),
          },
          !workflow && {
            key: 'logs',
            label: 'Logs',
            icon: 'ScrollText',
            screen: 'Logs',
            web: prefixed('logs'),
          },
          !workflow && {
            key: 'rum',
            label: 'RUM',
            icon: 'Activity',
            screen: 'RumSettings',
            web: prefixed('rum'),
          },
          !workflow && {
            key: 'replays',
            label: 'Replays',
            icon: 'MonitorPlay',
            screen: 'Replays',
            web: scoped('replays'),
          },
          !!project?.awsEnabled && {
            key: 'aws',
            label: 'AWS',
            icon: 'Cloud',
            screen: 'AwsProfiles',
            web: prefixed('aws'),
          },
          !!project?.infraEnabled && {
            key: 'infra',
            label: 'Infrastructure',
            icon: 'Server',
            screen: 'Infrastructure',
            web: prefixed('infra'),
          },
          !workflow && {
            key: 'security',
            label: 'Security',
            icon: 'ShieldAlert',
            screen: 'Security',
            web: scoped('security'),
          },
        ],
      },
      {
        key: 'ai',
        label: 'AI',
        entries: [
          hasReviewer && {
            key: 'reviewer',
            label: 'Reviewer',
            icon: 'ScanEye',
            screen: 'Reviewer',
            web: scoped('reviewer'),
          },
          {
            key: 'project-agents',
            label: 'Agents',
            icon: 'Bot',
            screen: 'ProjectAgents',
            web: prefixed('project-agents'),
          },
          {
            key: 'background-agents',
            label: 'Background Agents',
            icon: 'Sparkles',
            screen: 'BackgroundAgents',
            web: prefixed('project-background-agents'),
          },
          {
            key: 'skills',
            label: 'Skills',
            icon: 'Puzzle',
            screen: 'Skills',
            web: prefixed('skills'),
          },
          { key: 'wiki', label: 'Wiki', icon: 'BookOpen', screen: 'Wiki', web: scoped('wiki') },
        ],
      },
      {
        key: 'settings',
        label: 'Settings',
        entries: [
          {
            key: 'project-settings',
            label: 'Project Configuration',
            icon: 'Settings',
            screen: 'ProjectSettings',
            web: prefixed('project-settings'),
          },
          !workflow && {
            key: 'runners',
            label: 'Finalize CI',
            icon: 'Play',
            screen: 'Runners',
            web: prefixed('runners'),
          },
          !workflow && {
            key: 'dev-server',
            label: 'Previews',
            icon: 'Terminal',
            screen: 'DevServer',
            web: prefixed('devserver'),
          },
        ],
      },
    ];

  return groups
    .map((group) => ({
      ...group,
      entries: group.entries.filter(
        (entry): entry is ProjectDestination => !!entry && !omit.includes(entry.key),
      ),
    }))
    .filter((group) => group.key === 'support' || group.entries.length > 0);
}

/** The web route string for a destination (`kanban:p`, or `wiki` for a scoped one). */
export function webDestinationView(entry: ProjectDestination, projectId: string): string {
  return entry.web.scoped ? entry.web.view : `${entry.web.view}:${projectId}`;
}

/**
 * Whether the web app is showing this destination. Scoped views carry their
 * project in separate state, passed as `scopedProjectIds[view]`.
 */
export function webDestinationActive(
  entry: ProjectDestination,
  projectId: string,
  currentView: string,
  scopedProjectIds: Record<string, string | null | undefined> = {},
): boolean {
  if (entry.web.scoped) {
    return currentView === entry.web.view && scopedProjectIds[entry.web.view] === projectId;
  }
  if (entry.key === 'epics' && currentView.startsWith(`epic:${projectId}:`)) return true;
  return currentView === `${entry.web.view}:${projectId}`;
}

/** The views every project page switches between, in shortcut order. */
export const PROJECT_VIEWS = [
  { id: 'chat', label: 'Chat' },
  { id: 'code', label: 'Code' },
  { id: 'board', label: 'Board' },
  { id: 'epics', label: 'Epics' },
] as const;

export type ProjectView = (typeof PROJECT_VIEWS)[number]['id'];

/** Mobile: which tab a stack screen belongs to, or null for a More page. */
export function projectViewForScreen(screen: string | null | undefined): ProjectView | null {
  if (screen === 'Chat') return 'chat';
  if (screen === 'SessionChanges') return 'code';
  if (screen === 'Kanban') return 'board';
  if (screen === 'Epics' || screen === 'EpicDetail') return 'epics';
  return null;
}

import { afterEach, describe, it, expect } from 'vitest';
import {
  DEFAULT_VIEW,
  buildNavigationHash,
  consumeChatFocusRoute,
  consumeSessionDeepLink,
  getInitialNavigation,
  getInitialView,
  parseNavigationHash,
  parseNavigationPath,
  readNavigationStateFromLocation,
  seedSessionDeepLink,
  PANEL_NO_EPIC_VIEW,
  PANEL_TABS,
  buildPanelPath,
  panelTabForView,
  panelViewForTab,
  parsePanelPath,
  panelNavigationState,
  resolvePanelLink,
} from './navigation';

describe('navigation defaults', () => {
  afterEach(() => {
    window.history.replaceState(null, '', '/');
  });

  it('defaults the home view to Hub', () => {
    expect(DEFAULT_VIEW!).toBe('hub');
  });

  it('lands on Hub when nothing is requested', () => {
    expect(getInitialView()).toBe('hub');
    expect(getInitialView(undefined)).toBe('hub');
    expect(getInitialView('')).toBe('hub');
    expect(getInitialView('   ')).toBe('hub');
    expect(getInitialView(null)).toBe('hub');
    expect(getInitialNavigation()).toEqual({ view: 'hub', hubPane: 'agent' });
  });

  it('honors an explicit requested view', () => {
    expect(getInitialView('chat')).toBe('chat');
    expect(getInitialView('skills')).toBe('skills');
    expect(getInitialView('settings:account')).toBe('settings:account');
  });

  it('reads the initial view from the URL hash when no explicit view is passed', () => {
    window.history.replaceState(null, '', '/#/security/agent-hub');

    expect(getInitialView()).toBe('security');
    expect(getInitialNavigation()).toEqual({
      view: 'security',
      projectId: 'agent-hub',
      prNumber: null,
      designId: null,
      ticketId: null,
      hubPane: null,
    });
  });

  it('keeps explicit test hooks ahead of URL navigation', () => {
    window.history.replaceState(null, '', '/#/support/agent-hub');

    expect(getInitialView('chat')).toBe('chat');
    expect(getInitialNavigation('chat')).toEqual({ view: 'chat' });
  });

  it('round-trips project-scoped routes with detail params', () => {
    const hash = buildNavigationHash({
      view: 'pulls',
      projectId: 'agent-hub',
      prNumber: 313,
    });

    expect(hash).toBe('#/pulls/agent-hub?pr=313');
    expect(parseNavigationHash(hash)).toEqual({
      view: 'pulls',
      projectId: 'agent-hub',
      prNumber: 313,
      designId: null,
      ticketId: null,
      hubPane: null,
    });
  });

  it('round-trips a support route with a deep-linked ticket id', () => {
    const hash = buildNavigationHash({
      view: 'support',
      projectId: 'agent-hub',
      ticketId: 'ticket-42',
    });

    expect(hash).toBe('#/support/agent-hub?ticket=ticket-42');
    expect(parseNavigationHash(hash)).toEqual({
      view: 'support',
      projectId: 'agent-hub',
      prNumber: null,
      designId: null,
      ticketId: 'ticket-42',
      hubPane: null,
    });
  });

  it('omits the ticket param for a support route without a ticket', () => {
    expect(buildNavigationHash({ view: 'support', projectId: 'agent-hub' })).toBe(
      '#/support/agent-hub',
    );
  });

  it('does not emit a ticket param for non-support views', () => {
    expect(
      buildNavigationHash({ view: 'deployments', projectId: 'agent-hub', ticketId: 'ticket-1' }),
    ).toBe('#/deployments/agent-hub');
  });

  it('round-trips the simple chat shell without changing a full Hub URL', () => {
    expect(buildNavigationHash({ view: 'chat', shell: 'simple' })).toBe('#/chat?shell=simple');
    expect(parseNavigationHash('#/chat?shell=simple')).toMatchObject({
      view: 'chat',
      shell: 'simple',
    });
    expect(buildNavigationHash({ view: 'hub', hubPane: 'agent', shell: 'simple' })).toBe(
      '#/hub?shell=simple',
    );
    expect(parseNavigationHash('#/hub?shell=simple')).toMatchObject({
      view: 'hub',
      hubPane: 'agent',
      shell: 'simple',
    });
    expect(buildNavigationHash({ view: 'chat' })).toBe('#/chat');
    expect(parseNavigationHash('#/chat')?.shell).toBeUndefined();
  });

  it('folds Calendar into Hub and never treats it as project-scoped', () => {
    expect(buildNavigationHash({ view: 'hub', hubPane: 'calendar' })).toBe('#/hub/calendar');
    expect(buildNavigationHash({ view: 'calendar', projectId: 'agent-hub' })).toBe('#/calendar');

    expect(parseNavigationHash('#/calendar')).toEqual({
      view: 'hub',
      projectId: null,
      prNumber: null,
      designId: null,
      ticketId: null,
      hubPane: 'calendar',
    });
  });

  it('does not parse a trailing segment after calendar as a projectId', () => {
    expect(parseNavigationHash('#/calendar/agent-hub')?.projectId).toBeNull();
    expect(parseNavigationHash('#/calendar/agent-hub')?.view).toBe('hub');
    expect(parseNavigationHash('#/calendar/agent-hub')?.hubPane).toBe('calendar');
  });

  it('maps Home, Dashboard, Todos, and Gmail into Hub panes', () => {
    expect(parseNavigationHash('#/home')?.hubPane).toBe('today');
    expect(parseNavigationHash('#/dashboard')).toMatchObject({ view: 'hub', hubPane: 'org' });
    expect(parseNavigationHash('#/todos')).toMatchObject({ view: 'hub', hubPane: 'todos' });
    expect(parseNavigationHash('#/gmail')).toMatchObject({ view: 'hub', hubPane: 'mail' });
  });

  it('folds the retired org-wide support-overview link into the Hub support tab', () => {
    expect(parseNavigationHash('#/support-overview')).toMatchObject({
      view: 'hub',
      hubPane: 'support',
    });
    expect(buildNavigationHash({ view: 'hub', hubPane: 'support' })).toBe('#/hub/support');
    expect(parseNavigationHash('#/hub/support')).toMatchObject({
      view: 'hub',
      hubPane: 'support',
    });
  });

  it('round-trips Hub panes', () => {
    // The Server Agent is Hub's landing pane; the dashboard keeps a link.
    expect(buildNavigationHash({ view: 'hub', hubPane: 'agent' })).toBe('');
    expect(buildNavigationHash({ view: 'hub', hubPane: 'today' })).toBe('#/hub/today');
    expect(buildNavigationHash({ view: 'hub', hubPane: 'agent-settings' })).toBe(
      '#/hub/agent-settings',
    );
    expect(buildNavigationHash({ view: 'hub', hubPane: 'org' })).toBe('#/hub/org');
    expect(parseNavigationHash('#/hub')).toMatchObject({ view: 'hub', hubPane: 'agent' });
    expect(parseNavigationHash('#/hub/today')).toMatchObject({ view: 'hub', hubPane: 'today' });
    expect(parseNavigationHash('#/hub/mail')).toMatchObject({ view: 'hub', hubPane: 'mail' });
    // The removed Daily Summary pane opens the Summaries channel in Chat.
    expect(parseNavigationHash('#/hub/summary')).toMatchObject({
      view: 'hub',
      hubPane: 'chat',
      openSummaries: true,
    });
    expect(buildNavigationHash(parseNavigationHash('#/hub/summary')!)).toBe('#/hub/chat');
    expect(parseNavigationHash('#/hub/troubleshoot')).toMatchObject({
      view: 'hub',
      hubPane: 'agent',
    });
  });

  it('maps stale Sheets and Drive page links back to Hub', () => {
    expect(parseNavigationHash('#/sheets/agent-hub')).toEqual({
      view: 'hub',
      projectId: null,
      prNumber: null,
      designId: null,
      ticketId: null,
      hubPane: 'agent',
    });
    expect(parseNavigationHash('#/drive')).toMatchObject({ view: 'hub', projectId: null });
    expect(parseNavigationHash('#/autopilot/agent-hub')).toMatchObject({
      view: 'hub',
      projectId: null,
    });
  });

  it('maps stale Threads links back to Hub', () => {
    expect(parseNavigationHash('#/threads/agent-hub?thread=t1')).toMatchObject({
      view: 'hub',
      projectId: null,
      hubPane: 'agent',
    });
  });

  it('round-trips currentView strings that already carry their own target', () => {
    const hash = buildNavigationHash({ view: 'kanban:agent-hub' });

    expect(hash).toBe('#/kanban%3Aagent-hub');
    expect(parseNavigationHash(hash)?.view).toBe('kanban:agent-hub');
  });
});

describe('organization deep links', () => {
  it('round-trips the selected organization pinned to its Server', () => {
    const hash = buildNavigationHash({
      view: 'organizations',
      organizationId: 'org 1',
      serverId: 'server-a',
    });
    expect(hash).toBe('#/organizations?organization=org+1&server=server-a');
    expect(parseNavigationHash(hash)).toMatchObject({
      view: 'organizations',
      organizationId: 'org 1',
      serverId: 'server-a',
    });
  });
  it('ignores organization params on other views', () => {
    expect(buildNavigationHash({ view: 'chat', organizationId: 'o' })).toBe('#/chat');
    expect(parseNavigationHash('#/chat?organization=o')?.organizationId).toBeUndefined();
  });
});

describe('path deep links', () => {
  afterEach(() => {
    window.history.replaceState(null, '', '/');
  });

  it('resolves /projects/<id>/pulls/<number> to the PR detail route', () => {
    expect(parseNavigationPath('/projects/acmetracker/pulls/306')).toEqual({
      state: { view: 'pulls', projectId: 'acmetracker', prNumber: 306 },
      basePath: '',
    });
  });

  it('resolves a project-scoped path with no detail segment', () => {
    expect(parseNavigationPath('/projects/agent-hub/wiki')?.state).toEqual({
      view: 'wiki',
      projectId: 'agent-hub',
      prNumber: null,
    });
  });

  it('keeps a deployment path prefix as the basePath', () => {
    expect(parseNavigationPath('/hub/projects/agent-hub/pulls/12')).toEqual({
      state: { view: 'pulls', projectId: 'agent-hub', prNumber: 12 },
      basePath: '/hub',
    });
  });

  it('resolves a support ticket deep link with the ticket focused', () => {
    expect(parseNavigationPath('/projects/web/support', '?ticket=tk-1')?.state).toEqual({
      view: 'support',
      projectId: 'web',
      prNumber: null,
      ticketId: 'tk-1',
    });
  });

  it('resolves the board card deep link to the kanban view with the card focused', () => {
    expect(parseNavigationPath('/projects/acmetracker/board', '?card=card-abc')).toEqual({
      state: {
        view: 'kanban:acmetracker',
        projectId: 'acmetracker',
        cardId: 'card-abc',
      },
      basePath: '',
    });
  });

  it('resolves a board path with no card query to the kanban view', () => {
    expect(parseNavigationPath('/projects/acmetracker/board')?.state).toEqual({
      view: 'kanban:acmetracker',
      projectId: 'acmetracker',
      cardId: null,
    });
  });

  it('keeps a deployment prefix as basePath for a board card link', () => {
    expect(parseNavigationPath('/hub/projects/agent-hub/board', '?card=xyz')).toEqual({
      state: { view: 'kanban:agent-hub', projectId: 'agent-hub', cardId: 'xyz' },
      basePath: '/hub',
    });
  });

  it('ignores paths that are not project-scoped view deep links', () => {
    expect(parseNavigationPath('/')).toBeNull();
    expect(parseNavigationPath('/projects/agent-hub')).toBeNull();
    expect(parseNavigationPath('/projects/agent-hub/not-a-view')).toBeNull();
    expect(parseNavigationPath('/dashboard')).toBeNull();
    expect(parseNavigationPath('')).toBeNull();
  });

  it('ignores a non-numeric or non-positive PR segment', () => {
    expect(parseNavigationPath('/projects/p/pulls/abc')?.state.prNumber).toBeNull();
    expect(parseNavigationPath('/projects/p/pulls/0')?.state.prNumber).toBeNull();
  });

  it('routes a pasted path link when there is no hash at all', () => {
    window.history.replaceState(null, '', '/projects/acmetracker/pulls/306');

    expect(getInitialNavigation()).toEqual({
      view: 'pulls',
      projectId: 'acmetracker',
      prNumber: 306,
    });
  });

  it('routes a pasted board card link (no hash) to the kanban view with the card', () => {
    window.history.replaceState(null, '', '/projects/acmetracker/board?card=card-abc');

    expect(getInitialNavigation()).toEqual({
      view: 'kanban:acmetracker',
      projectId: 'acmetracker',
      cardId: 'card-abc',
    });
  });

  it('reads the board card id from location', () => {
    window.history.replaceState(null, '', '/projects/acmetracker/board?card=card-abc');

    expect(readNavigationStateFromLocation()).toMatchObject({
      view: 'kanban:acmetracker',
      projectId: 'acmetracker',
      cardId: 'card-abc',
    });
  });

  it('recovers the PR number from the path when the hash lost it', () => {
    window.history.replaceState(null, '', '/projects/acmetracker/pulls/306#/pulls/acmetracker');

    expect(readNavigationStateFromLocation()).toMatchObject({
      view: 'pulls',
      projectId: 'acmetracker',
      prNumber: 306,
    });
  });

  it('lets the hash win when it points somewhere else entirely', () => {
    window.history.replaceState(null, '', '/projects/acmetracker/pulls/306#/wiki/agent-hub');

    expect(readNavigationStateFromLocation()).toMatchObject({
      view: 'wiki',
      projectId: 'agent-hub',
      prNumber: null,
    });
  });

  it('lets the hash PR number win over the path one', () => {
    window.history.replaceState(null, '', '/projects/p/pulls/306#/pulls/p?pr=99');

    expect(readNavigationStateFromLocation()?.prNumber).toBe(99);
  });
});

describe('Hub Chat message links', () => {
  it('reads the channel and message from a chat link', () => {
    expect(parseNavigationHash('#/hub/chat?channel=gen&message=m1')).toMatchObject({
      view: 'hub',
      hubPane: 'chat',
      chatChannelId: 'gen',
      chatMessageId: 'm1',
    });
  });

  it('ignores chat parameters on other panes', () => {
    expect(parseNavigationHash('#/hub/mail?channel=gen')?.chatChannelId).toBeUndefined();
  });

  it('drops the one-shot parameters from the address bar without a history entry', () => {
    window.history.replaceState(null, '', '/#/hub/chat?channel=gen&message=m1');
    const length = window.history.length;
    consumeChatFocusRoute();
    expect(window.location.hash).toBe('#/hub/chat');
    expect(window.history.length).toBe(length);
    expect(buildNavigationHash({ view: 'hub', hubPane: 'chat', chatChannelId: 'gen' })).toBe(
      '#/hub/chat',
    );
  });

  it('replaces an old Daily Summary link with the Chat pane once applied', () => {
    window.history.replaceState(null, '', '/#/hub/summary');
    consumeChatFocusRoute();
    expect(window.location.hash).toBe('#/hub/chat');
  });
});

describe('session deep link', () => {
  afterEach(() => {
    window.history.replaceState(null, '', '/');
  });

  it('reads the session and agent from a chat hash', () => {
    expect(parseNavigationHash('#/chat?session=s-1&agent=app-dev')).toMatchObject({
      view: 'chat',
      sessionId: 's-1',
      agentId: 'app-dev',
    });
  });

  it('reads a Finalize run to show in that session, one-shot', () => {
    const route = parseNavigationHash('#/chat?project=acme&session=s-1&agent=dev&run=run-1');
    expect(route).toMatchObject({ sessionId: 's-1', agentId: 'dev', finalizeRunId: 'run-1' });
    expect(buildNavigationHash(route!)).not.toContain('run=');
    expect(parseNavigationHash('#/chat?run=run-1')?.finalizeRunId).toBeUndefined();
  });

  it('ignores a session without its agent or on another view', () => {
    expect(parseNavigationHash('#/chat?session=s-1')?.sessionId).toBeUndefined();
    expect(parseNavigationHash('#/wiki/p?session=s-1&agent=a')?.sessionId).toBeUndefined();
  });

  it('is one-shot: never written back to the hash', () => {
    expect(buildNavigationHash({ view: 'chat', sessionId: 's-1', agentId: 'a' })).toBe('#/chat');
  });

  it('seeds the stored selection the normal restore reads', () => {
    const store = new Map<string, string>();
    const storage = { setItem: (k: string, v: string) => void store.set(k, v) };
    const route = parseNavigationHash('#/chat?session=s-1&agent=app-dev');
    expect(seedSessionDeepLink(route, storage)).toBe(true);
    expect(store.get('activeAgentId')).toBe('app-dev');
    expect(store.get('activeSessionId:app-dev')).toBe('s-1');
    expect(seedSessionDeepLink(parseNavigationHash('#/chat'), storage)).toBe(false);
  });

  it('drops the parameters from the address bar once applied', () => {
    window.history.replaceState(null, '', '/#/chat?session=s-1&agent=app-dev');
    expect(getInitialNavigation()).toMatchObject({ sessionId: 's-1', agentId: 'app-dev' });
    consumeSessionDeepLink();
    expect(window.location.hash).toBe('#/chat');
  });
});

describe('panel route', () => {
  afterEach(() => {
    window.history.replaceState(null, '', '/');
  });

  it('parses the session panel path with the chat tab by default', () => {
    expect(parsePanelPath('/panel/agent-hub/session/s-1')).toEqual({
      projectId: 'agent-hub',
      sessionId: 's-1',
      tab: 'chat',
      agentId: null,
      basePath: '',
    });
  });

  it('reads the tab from a path segment or a query, and keeps a path prefix', () => {
    expect(parsePanelPath('/hub/panel/p/session/s/board', '?agent=dev')).toMatchObject({
      tab: 'board',
      agentId: 'dev',
      basePath: '/hub',
    });
    expect(parsePanelPath('/panel/p/session/s', '?tab=wiki')?.tab).toBe('wiki');
    expect(parsePanelPath('/panel/p/session/s/nonsense')?.tab).toBe('chat');
  });

  it('carries a card for the Board tab and an epic for the Epic tab', () => {
    const board = buildPanelPath({ projectId: 'p', sessionId: 's', tab: 'board', cardId: 'c 1' });
    expect(board).toBe('/panel/p/session/s/board?card=c+1');
    const [boardPath, boardQuery] = board.split('?');
    expect(parsePanelPath(boardPath, `?${boardQuery}`)).toMatchObject({
      tab: 'board',
      cardId: 'c 1',
    });
    const epic = buildPanelPath({ projectId: 'p', sessionId: 's', tab: 'epic', epicId: 'e1' });
    expect(epic).toBe('/panel/p/session/s/epic?epic=e1');
    // A target only applies to its own tab.
    expect(buildPanelPath({ projectId: 'p', sessionId: 's', tab: 'chat', cardId: 'c' })).toBe(
      '/panel/p/session/s',
    );
    expect(parsePanelPath('/panel/p/session/s/wiki', '?card=c&epic=e')).not.toHaveProperty(
      'cardId',
    );
  });

  it('carries a Finalize step log on the Chat tab', () => {
    const log = { runId: 'run-1', stepIndex: 3, name: 'lint' };
    const path = buildPanelPath({ projectId: 'p', sessionId: 's', tab: 'chat', log });
    expect(path).toBe('/panel/p/session/s?log=run-1%3A3&logName=lint');
    const [pathname, query] = path.split('?');
    expect(parsePanelPath(pathname, `?${query}`)?.log).toEqual(log);
    expect(parsePanelPath('/panel/p/session/s', '?log=run-1:2')?.log).toEqual({
      runId: 'run-1',
      stepIndex: 2,
      name: null,
    });
    // Only on the Chat tab, and only a well-formed run id and step.
    expect(buildPanelPath({ projectId: 'p', sessionId: 's', tab: 'board', log })).toBe(
      '/panel/p/session/s/board',
    );
    expect(parsePanelPath('/panel/p/session/s/board', '?log=run-1:3')).not.toHaveProperty('log');
    expect(parsePanelPath('/panel/p/session/s', '?log=run-1:0')).not.toHaveProperty('log');
    expect(parsePanelPath('/panel/p/session/s', '?log=../x:3')).not.toHaveProperty('log');
  });

  it('opens the panel on the card or epic it names', () => {
    const card = parsePanelPath('/panel/p/session/s/board', '?card=c1')!;
    expect(panelNavigationState(card)).toMatchObject({ view: 'kanban:p', cardId: 'c1' });
    const epic = parsePanelPath('/panel/p/session/s/epic', '?epic=e1')!;
    expect(panelNavigationState(epic).view).toBe('epic:p:e1');
  });

  it('rejects paths that are not a session panel', () => {
    expect(parsePanelPath('/')).toBeNull();
    expect(parsePanelPath('/panel/p')).toBeNull();
    expect(parsePanelPath('/panel/p/cards/s')).toBeNull();
    expect(parsePanelPath('/projects/p/board')).toBeNull();
  });

  it('round-trips through buildPanelPath', () => {
    for (const tab of PANEL_TABS) {
      const path = buildPanelPath({ projectId: 'a b', sessionId: 's/1', tab, basePath: '/x' });
      const [pathname, query] = path.split('?');
      expect(parsePanelPath(pathname, query ? `?${query}` : '')).toEqual({
        projectId: 'a b',
        sessionId: 's/1',
        tab,
        agentId: null,
        basePath: '/x',
      });
    }
    expect(buildPanelPath({ projectId: 'p', sessionId: 's', tab: 'epic', agentId: 'dev' })).toBe(
      '/panel/p/session/s/epic?agent=dev',
    );
  });

  it('maps tabs to views and back', () => {
    expect(panelViewForTab('chat', 'p')).toBe('chat');
    expect(panelViewForTab('board', 'p')).toBe('kanban:p');
    expect(panelViewForTab('epic', 'p', 'e1')).toBe('epic:p:e1');
    expect(panelViewForTab('epic', 'p')).toBe(PANEL_NO_EPIC_VIEW);
    expect(panelViewForTab('wiki', 'p')).toBe('wiki');
    for (const tab of PANEL_TABS) {
      expect(panelTabForView(panelViewForTab(tab, 'p', 'e1'))).toBe(tab);
    }
    expect(panelTabForView(PANEL_NO_EPIC_VIEW)).toBe('epic');
    expect(panelTabForView('epics:p')).toBe('epic');
    expect(panelTabForView('pulls')).toBeNull();
  });

  it('starts the app on the panel session and tab', () => {
    window.history.replaceState(null, '', '/panel/p/session/s-1/board?agent=dev');
    expect(getInitialNavigation()).toMatchObject({
      view: 'kanban:p',
      projectId: 'p',
      sessionId: 's-1',
      agentId: 'dev',
      panel: { projectId: 'p', sessionId: 's-1', tab: 'board' },
    });
  });
});

describe('resolvePanelLink', () => {
  const origin = 'https://hub.test';

  it('keeps board card links in the panel', () => {
    expect(resolvePanelLink('https://hub.test/projects/p/board?card=c1', origin, 'p')).toEqual({
      tab: 'board',
      projectId: 'p',
      cardId: 'c1',
    });
    expect(resolvePanelLink('/#/kanban%3Aq?card=c2', origin, 'p')).toEqual({
      tab: 'board',
      projectId: 'q',
      cardId: 'c2',
    });
  });

  it('keeps epic links in the panel', () => {
    expect(resolvePanelLink('/#/epic%3Ap%3Ae1', origin, 'p')).toEqual({
      tab: 'epic',
      projectId: 'p',
      epicId: 'e1',
    });
    expect(resolvePanelLink('/#/epics%3Ap', origin, 'p')).toEqual({
      tab: 'epic',
      projectId: 'p',
      epicId: null,
    });
  });

  it('keeps wiki links in the panel, with the page when named', () => {
    expect(resolvePanelLink('/projects/p/wiki/deploy-notes', origin, 'p')).toEqual({
      tab: 'wiki',
      projectId: 'p',
      slug: 'deploy-notes',
    });
    expect(resolvePanelLink('/#/wiki/p?page=setup', origin, 'x')).toEqual({
      tab: 'wiki',
      projectId: 'p',
      slug: 'setup',
    });
  });

  it('leaves other links alone', () => {
    expect(resolvePanelLink('https://github.com/a/b/pull/1', origin, 'p')).toBeNull();
    expect(resolvePanelLink('https://other.test/projects/p/board?card=c', origin, 'p')).toBeNull();
    expect(resolvePanelLink('/projects/p/pulls/3', origin, 'p')).toBeNull();
    expect(resolvePanelLink('/#/chat?session=s&agent=a', origin, 'p')).toBeNull();
    expect(resolvePanelLink('', origin, 'p')).toBeNull();
    expect(resolvePanelLink('mailto:a@b.c', origin, 'p')).toBeNull();
  });
});

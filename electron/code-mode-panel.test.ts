import { describe, expect, it } from 'vitest';
import {
  codeModePanelApiAllowed,
  buildCodeModePanelUrl,
  createCodeModePanelRegistry,
  isPanelUrlOnHub,
  panelAwareBridgeAllowed,
  panelConnectionConfig,
  panelMayWriteAuth,
  panelStateForLoadFailure,
  panelStateForResponse,
  panelShowsTab,
} from './code-mode-panel.js';
import { isAllowedBridgeOrigin } from './local-session-bridge.js';
import { remoteAuthHeaders } from './remote-auth-scope.js';
import { buildPanelPath } from '../shared/utils/panelRoute.js';

const HUB = 'https://hub.example.com';
const LOCAL = 'http://localhost:3051';
const LOCAL_ORIGINS = [LOCAL, 'http://127.0.0.1:3051'];

describe('panel URL', () => {
  it('opens the Chat tab on the session by default', () => {
    expect(buildCodeModePanelUrl(HUB, { projectId: 'proj', sessionId: 's-1' })).toBe(
      'https://hub.example.com/panel/proj/session/s-1',
    );
  });

  it('keeps a Hub path prefix and drops a trailing slash', () => {
    expect(
      buildCodeModePanelUrl('https://example.com/agent-hub/', {
        projectId: 'proj',
        sessionId: 's-1',
        tab: 'board',
      }),
    ).toBe('https://example.com/agent-hub/panel/proj/session/s-1/board');
  });

  it('encodes ids and names the tab', () => {
    expect(buildCodeModePanelUrl(HUB, { projectId: 'a b', sessionId: 's/1?x', tab: 'wiki' })).toBe(
      'https://hub.example.com/panel/a%20b/session/s%2F1%3Fx/wiki',
    );
  });

  it('opens a card on the Board tab and an epic on the Epic tab, with the shared path rules', () => {
    expect(
      buildCodeModePanelUrl(HUB, {
        projectId: 'proj',
        sessionId: 's-1',
        tab: 'board',
        cardId: 'c-1',
      }),
    ).toBe(
      `${HUB}${buildPanelPath({ projectId: 'proj', sessionId: 's-1', tab: 'board', cardId: 'c-1' })}`,
    );
    expect(
      buildCodeModePanelUrl(HUB, {
        projectId: 'proj',
        sessionId: 's-1',
        tab: 'board',
        cardId: 'c-1',
      }),
    ).toBe('https://hub.example.com/panel/proj/session/s-1/board?card=c-1');
    expect(
      buildCodeModePanelUrl('https://example.com/agent-hub/', {
        projectId: 'proj',
        sessionId: 's-1',
        tab: 'epic',
        epicId: 'e-1',
      }),
    ).toBe('https://example.com/agent-hub/panel/proj/session/s-1/epic?epic=e-1');
  });

  it('opens a Finalize step log over the Chat tab', () => {
    expect(
      buildCodeModePanelUrl(HUB, {
        projectId: 'proj',
        sessionId: 's-1',
        tab: 'chat',
        log: { runId: 'run-1', stepIndex: 3, name: 'e2e (2)' },
      }),
    ).toBe('https://hub.example.com/panel/proj/session/s-1?log=run-1%3A3&logName=e2e+%282%29');
  });

  it('refuses a non-http Hub URL', () => {
    expect(buildCodeModePanelUrl('file:///etc', { projectId: 'p', sessionId: 's' })).toBeNull();
  });

  it('builds the local server panel URL, with and without a base path', () => {
    expect(buildCodeModePanelUrl(LOCAL, { projectId: 'proj', sessionId: 's-1' })).toBe(
      'http://localhost:3051/panel/proj/session/s-1',
    );
    expect(
      buildCodeModePanelUrl('http://127.0.0.1:3051/hub/', {
        projectId: 'proj',
        sessionId: 's-1',
        tab: 'epic',
      }),
    ).toBe('http://127.0.0.1:3051/hub/panel/proj/session/s-1/epic');
  });

  it('keeps a local panel on the local server origin', () => {
    expect(isPanelUrlOnHub('http://localhost:3051/panel/p/session/s/wiki', LOCAL)).toBe(true);
    expect(isPanelUrlOnHub('http://localhost:3050/', LOCAL)).toBe(false);
    expect(isPanelUrlOnHub('http://127.0.0.1:3051/', LOCAL)).toBe(false);
    expect(isPanelUrlOnHub(HUB, LOCAL)).toBe(false);
  });

  it('stays on the Hub origin only', () => {
    expect(isPanelUrlOnHub('https://hub.example.com/panel/p/session/s/board', HUB)).toBe(true);
    expect(isPanelUrlOnHub('https://evil.example.com/', HUB)).toBe(false);
    expect(isPanelUrlOnHub('http://hub.example.com/', HUB)).toBe(false);
  });
});

describe('panel preload gate', () => {
  const remoteBases = [HUB, 'https://other-hub.example.com'];
  const gate = (origin: string | null | undefined) =>
    isAllowedBridgeOrigin(origin, { remoteBases, localOrigins: ['http://localhost:3051'] });

  it("lets a panel on its own session's Hub use the bridge", () => {
    expect(
      panelAwareBridgeAllowed({
        senderOrigin: HUB,
        panelHubUrl: HUB,
        isAllowedBridgeOrigin: gate,
      }),
    ).toBe(true);
  });

  it('refuses a panel that is on another configured Hub', () => {
    expect(
      panelAwareBridgeAllowed({
        senderOrigin: 'https://other-hub.example.com',
        panelHubUrl: HUB,
        isAllowedBridgeOrigin: gate,
      }),
    ).toBe(false);
  });

  it('refuses a panel on a page outside the configured Hubs', () => {
    expect(
      panelAwareBridgeAllowed({
        senderOrigin: 'https://evil.example.com',
        panelHubUrl: 'https://evil.example.com',
        isAllowedBridgeOrigin: gate,
      }),
    ).toBe(false);
  });

  it('never gives a local panel the bridge or the machine id', () => {
    const permissive = () => true;
    expect(
      panelAwareBridgeAllowed({
        senderOrigin: LOCAL,
        panelHubUrl: LOCAL,
        panelKind: 'local',
        isAllowedBridgeOrigin: permissive,
      }),
    ).toBe(false);
  });

  it('leaves the main window on the normal gate', () => {
    expect(
      panelAwareBridgeAllowed({
        senderOrigin: 'https://other-hub.example.com',
        panelHubUrl: null,
        isAllowedBridgeOrigin: gate,
      }),
    ).toBe(true);
  });

  it('registry maps panel webContents to their Hub and session', () => {
    const reg = createCodeModePanelRegistry();
    reg.register(7, HUB, 's-1');
    expect(reg.hubFor(7)).toBe(HUB);
    expect(reg.sessionFor(7)).toBe('s-1');
    expect(reg.sessionFor(8)).toBeNull();
    expect(reg.hubFor(8)).toBeNull();
    expect(reg.hubFor(undefined)).toBeNull();
    expect(reg.kindFor(7)).toBe('remote');
    reg.register(9, LOCAL, 's-2', 'local');
    expect(reg.kindFor(9)).toBe('local');
    expect(reg.kindFor(8)).toBeNull();
    reg.unregister(7);
    expect(reg.hubFor(7)).toBeNull();
  });
});

describe('Code mode panel API gate', () => {
  const gate = (origin: string | null | undefined) =>
    isAllowedBridgeOrigin(origin, {
      remoteBases: [HUB, 'https://other-hub.example.com'],
      localOrigins: ['http://localhost:3051'],
    });
  const allow = (senderOrigin: string, panelHubUrl: string | null, panelSessionId: string | null) =>
    codeModePanelApiAllowed({
      senderOrigin,
      panelHubUrl,
      panelSessionId,
      isAllowedBridgeOrigin: gate,
    });

  it("gives the API to a panel on its own session's Hub", () => {
    expect(allow(HUB, HUB, 's-1')).toBe(true);
  });

  it('refuses a panel that navigated to another origin', () => {
    expect(allow('https://evil.example', HUB, 's-1')).toBe(false);
    expect(allow('https://other-hub.example.com', HUB, 's-1')).toBe(false);
  });

  it('refuses the main window and any page that is not a panel, even on a trusted Hub', () => {
    expect(allow(HUB, null, null)).toBe(false);
    expect(allow('https://other-hub.example.com', null, null)).toBe(false);
  });

  it('refuses a panel whose Hub no longer passes the normal gate', () => {
    expect(
      codeModePanelApiAllowed({
        senderOrigin: HUB,
        panelHubUrl: HUB,
        panelSessionId: 's-1',
        isAllowedBridgeOrigin: () => false,
      }),
    ).toBe(false);
  });

  it('refuses a panel registered without a session', () => {
    expect(allow(HUB, HUB, null)).toBe(false);
  });

  describe('local panel', () => {
    const isLocalOrigin = (origin: string | null | undefined) =>
      !!origin && LOCAL_ORIGINS.includes(origin);
    const allowLocal = (
      senderOrigin: string,
      panelHubUrl: string | null,
      panelKind: 'local' | 'remote' | null = 'local',
    ) =>
      codeModePanelApiAllowed({
        senderOrigin,
        panelHubUrl,
        panelSessionId: panelHubUrl ? 's-1' : null,
        panelKind,
        isAllowedBridgeOrigin: gate,
        isLocalOrigin,
      });

    it('gives the API to a local panel on the local server origin', () => {
      expect(allowLocal(LOCAL, LOCAL)).toBe(true);
    });

    it('refuses a local panel that navigated elsewhere', () => {
      expect(allowLocal(HUB, LOCAL)).toBe(false);
      expect(allowLocal('http://127.0.0.1:3051', LOCAL)).toBe(false);
      expect(allowLocal('https://evil.example', LOCAL)).toBe(false);
    });

    it('refuses a panel registered as local on an origin that is not the local server', () => {
      expect(allowLocal(HUB, HUB)).toBe(false);
    });

    it('refuses the main window on the local UI', () => {
      expect(allowLocal(LOCAL, null, null)).toBe(false);
    });

    it('refuses a remote panel on the local origin', () => {
      expect(allowLocal(LOCAL, LOCAL, 'remote')).toBe(false);
    });
  });
});

describe('panel connection and sign-in', () => {
  it("passes the connection through when it is the panel's Hub", () => {
    const conn = { mode: 'remote', remoteUrl: `${HUB}/`, apiKey: 'k' };
    expect(panelConnectionConfig(conn, HUB)).toBe(conn);
    expect(panelMayWriteAuth(conn, HUB)).toBe(true);
  });

  it('points a panel at its own Hub without another Hub key', () => {
    const conn = { mode: 'remote', remoteUrl: 'https://other.example.com', apiKey: 'other-key' };
    expect(panelConnectionConfig(conn, 'https://example.com/prefix/')).toEqual({
      mode: 'remote',
      remoteUrl: 'https://example.com/prefix',
      apiKey: '',
    });
    expect(panelMayWriteAuth(conn, HUB)).toBe(false);
    expect(panelMayWriteAuth({ mode: 'local', remoteUrl: '', apiKey: '' }, HUB)).toBe(false);
  });
});

describe('local panel connection and credentials', () => {
  const remoteA = { mode: 'remote', remoteUrl: HUB, apiKey: 'hub-a-key' };
  const localConn = { mode: 'local', remoteUrl: '', apiKey: '' };
  const hubAJwt = { token: 'hub-a-jwt', origin: HUB };

  it('gives a local panel same-origin local mode while the app is on remote Hub A', () => {
    expect(panelConnectionConfig(remoteA, LOCAL, 'local')).toEqual(localConn);
    expect(panelConnectionConfig(localConn, LOCAL, 'local')).toEqual(localConn);
  });

  it('never lets a local panel write the sign-in slot', () => {
    expect(panelMayWriteAuth(remoteA, LOCAL, 'local')).toBe(false);
    expect(panelMayWriteAuth(localConn, LOCAL, 'local')).toBe(false);
    // Even a connection that names the local origin as its remote.
    expect(
      panelMayWriteAuth({ mode: 'remote', remoteUrl: LOCAL, apiKey: '' }, LOCAL, 'local'),
    ).toBe(false);
  });

  it('app on remote Hub A, panel on local: local requests carry no Hub A JWT or key', () => {
    for (const url of [
      `${LOCAL}/panel/proj/session/s-1`,
      `${LOCAL}/api/sessions/s-1/messages`,
      'ws://localhost:3051/ws',
      'http://127.0.0.1:3051/api/agents',
    ]) {
      expect(
        remoteAuthHeaders({ connection: remoteA, authRecord: hubAJwt, requestUrl: url }),
      ).toEqual({});
      expect(remoteAuthHeaders({ connection: remoteA, authRecord: null, requestUrl: url })).toEqual(
        {},
      );
    }
    // Hub A's own panel still gets its sign-in.
    expect(
      remoteAuthHeaders({ connection: remoteA, authRecord: hubAJwt, requestUrl: `${HUB}/api/x` }),
    ).toEqual({ Authorization: 'Bearer hub-a-jwt' });
  });

  it('app in local mode, panel on remote Hub A: nothing local goes to Hub A', () => {
    const localJwt = { token: 'local-jwt', origin: LOCAL };
    expect(
      remoteAuthHeaders({
        connection: localConn,
        authRecord: localJwt,
        requestUrl: `${HUB}/api/x`,
      }),
    ).toEqual({});
    expect(panelConnectionConfig(localConn, HUB)).toEqual({
      mode: 'remote',
      remoteUrl: HUB,
      apiKey: '',
    });
    expect(panelMayWriteAuth(localConn, HUB)).toBe(false);
  });
});

describe('panel load state', () => {
  it('goes offline on a main-frame failure with the Hub host', () => {
    expect(
      panelStateForLoadFailure('https://hub.example.com:8443/x', {
        errorCode: -105,
        errorDescription: 'ERR_NAME_NOT_RESOLVED',
        isMainFrame: true,
      }),
    ).toEqual({
      state: 'offline',
      host: 'hub.example.com:8443',
      message: 'ERR_NAME_NOT_RESOLVED',
    });
  });

  it('ignores subframe failures and superseded loads', () => {
    expect(
      panelStateForLoadFailure(HUB, { errorCode: -105, errorDescription: '', isMainFrame: false }),
    ).toBeNull();
    expect(
      panelStateForLoadFailure(HUB, { errorCode: -3, errorDescription: '', isMainFrame: true }),
    ).toBeNull();
  });

  it('treats a 5xx page as offline', () => {
    expect(panelStateForResponse(HUB, 502)).toMatchObject({ state: 'offline' });
    expect(panelStateForResponse(HUB, 200)).toBeNull();
    expect(panelStateForResponse(HUB, 404)).toBeNull();
  });
});

describe('panelShowsTab', () => {
  const route = { projectId: 'proj', sessionId: 's-1' };
  it('reads the live URL, ignoring query and trailing slash', () => {
    const chat = 'https://example.com/hub/panel/proj/session/s-1';
    expect(
      panelShowsTab(`${chat}/?agent=a`, 'https://example.com/hub', { ...route, tab: 'chat' }),
    ).toBe(true);
    expect(
      panelShowsTab(`${chat}/board`, 'https://example.com/hub', { ...route, tab: 'chat' }),
    ).toBe(false);
    expect(
      panelShowsTab(`${chat}/board`, 'https://example.com/hub', { ...route, tab: 'board' }),
    ).toBe(true);
    expect(panelShowsTab('', 'https://example.com/hub', { ...route, tab: 'chat' })).toBe(false);
  });
});

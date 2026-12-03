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

const HUB = 'https://hub.example.com';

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

  it('refuses a non-http Hub URL', () => {
    expect(buildCodeModePanelUrl('file:///etc', { projectId: 'p', sessionId: 's' })).toBeNull();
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

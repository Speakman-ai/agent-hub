/**
 * The extension's service worker: holds the socket to the Hub, the
 * per-session tab groups, and answers the popup and options page.
 */
import { HubConnection, type SocketLike } from './hub-connection.js';
import { SessionTabs, type SavedSessionTabs } from './session-tabs.js';
import { createExtensionHost } from './extension-host.js';
import { createChromeControl, type ChromeControl } from './control.js';
import { hubSettings } from './settings.js';
import { publishConnectionState } from './state-feed.js';
import type { ActionReply, ExtensionRequest, StateReply } from './messages.js';
import type { ChromeDebuggerApi } from './debugger-target.js';

const SAVED_TABS_KEY = 'sessionTabs';
const WAKE_ALARM = 'agenthub-wake';
const log = (m: string) => console.warn(m);

function browserName(): string {
  const ua = navigator.userAgent;
  const version = /Chrome\/(\d+)/.exec(ua)?.[1];
  const os = /Mac OS X/.test(ua)
    ? 'macOS'
    : /Windows/.test(ua)
      ? 'Windows'
      : /CrOS/.test(ua)
        ? 'ChromeOS'
        : /Linux/.test(ua)
          ? 'Linux'
          : 'unknown OS';
  return `Chrome${version ? ` ${version}` : ''} on ${os}`;
}

const tabs = new SessionTabs({
  tabs: chrome.tabs as never,
  tabGroups: chrome.tabGroups as never,
  debuggerApi: chrome.debugger as unknown as ChromeDebuggerApi,
  save: (state) => void chrome.storage.session.set({ [SAVED_TABS_KEY]: state }),
  onTabAttached: (_sessionId, tabId, target) => control.watch(tabId, target),
  log,
});

const control: ChromeControl = createChromeControl({ tabs, log });

const connection = new HubConnection({
  createSocket: (url, protocols) => new WebSocket(url, protocols) as unknown as SocketLike,
  loadSettings: () => hubSettings(chrome.storage.local as never, () => crypto.randomUUID()),
  browserName,
  extensionVersion: chrome.runtime.getManifest().version,
  sessions: () => tabs.sessionIds(),
  onFrame: (frame) => host.onFrame(frame),
  onState: (state) => publishConnectionState(chrome.runtime as never, state),
  log,
});

const host = createExtensionHost({
  tabs,
  control,
  send: (frame) => connection.send(frame),
  log,
});

chrome.tabs.onRemoved.addListener((tabId) => tabs.onTabRemoved(tabId));
chrome.tabs.onUpdated.addListener((tabId, change, tab) => tabs.onTabUpdated(tabId, change, tab));
chrome.tabs.onActivated.addListener(({ tabId }) => tabs.onTabActivated(tabId));
chrome.tabGroups.onRemoved.addListener((group) => tabs.onGroupRemoved(group.id));

// Chrome may still stop an idle worker; the alarm brings it back to reconnect.
chrome.alarms.create(WAKE_ALARM, { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === WAKE_ALARM) void connection.wake();
});

chrome.runtime.onMessage.addListener((raw: ExtensionRequest, _sender, reply) => {
  void (async () => {
    switch (raw?.type) {
      case 'get-state':
        reply({
          connection: connection.state,
          tabSession: typeof raw.tabId === 'number' ? tabs.sessionOfTab(raw.tabId) : null,
        } satisfies StateReply);
        return;
      case 'list-sessions':
        reply(await host.listSessions());
        return;
      case 'attach-tab':
        try {
          await tabs.attachTab(raw.sessionId, raw.tabId, { label: raw.label });
          reply({ ok: true } satisfies ActionReply);
        } catch (err) {
          reply({ ok: false, error: (err as Error)?.message || 'Could not attach the tab.' });
        }
        return;
      case 'detach-tab':
        tabs.detachTab(raw.tabId);
        reply({ ok: true } satisfies ActionReply);
        return;
      case 'settings-changed':
        await connection.restart();
        reply({ ok: true } satisfies ActionReply);
        return;
      default:
        reply({ ok: false, error: 'Unknown request.' });
    }
  })();
  return true;
});

void (async () => {
  const saved = (await chrome.storage.session.get(SAVED_TABS_KEY))[SAVED_TABS_KEY] as
    | SavedSessionTabs
    | undefined;
  await tabs.restore(saved);
  await connection.ensure();
})();

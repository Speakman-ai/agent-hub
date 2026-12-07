import type { ActionReply, ListSessionsReply, StateReply } from './messages.js';
import { statusText } from './status-text.js';
import { watchConnection } from './state-feed.js';
import type { HubConnectionState } from './hub-connection.js';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

function show(id: string, on: boolean) {
  $(id).classList.toggle('hidden', !on);
}

function setError(text: string) {
  $('error').textContent = text;
}

async function main() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const tabId = tab?.id;
  const state = (await chrome.runtime.sendMessage({ type: 'get-state', tabId })) as StateReply;
  const render = (c: HubConnectionState) => {
    const status = statusText(c);
    $('status').textContent = status.text;
    $('status').className = `status ${status.ok ? 'ok' : 'warn'}`;
  };
  render(state.connection);
  $('options').onclick = () => void chrome.runtime.openOptionsPage();
  if (tabId === undefined || state.connection.state !== 'connected') {
    // Not connected yet: once it connects, start over to offer sharing.
    const feed = watchConnection(chrome.runtime as never, (c) => {
      render(c);
      if (c.state === 'connected') {
        feed.stop();
        void main();
      }
    });
    return;
  }

  if (state.tabSession) {
    show('attached', true);
    $('detach').onclick = async () => {
      const r = (await chrome.runtime.sendMessage({ type: 'detach-tab', tabId })) as ActionReply;
      if (r.ok) window.close();
      else setError(r.error);
    };
    return;
  }

  const list = (await chrome.runtime.sendMessage({ type: 'list-sessions' })) as ListSessionsReply;
  if (!list.ok) {
    setError(list.error);
    return;
  }
  const select = $<HTMLSelectElement>('session');
  for (const s of list.sessions) {
    const opt = document.createElement('option');
    opt.value = s.id;
    opt.textContent = s.agentName ? `${s.name} (${s.agentName})` : s.name;
    opt.dataset.label = s.name;
    select.appendChild(opt);
  }
  if (!list.sessions.length) {
    setError('You have no open sessions on this Hub.');
    return;
  }
  show('attach', true);
  $('attachBtn').onclick = async () => {
    const opt = select.selectedOptions[0];
    if (!opt) return;
    const r = (await chrome.runtime.sendMessage({
      type: 'attach-tab',
      tabId,
      sessionId: opt.value,
      label: opt.dataset.label ?? opt.textContent ?? '',
    })) as ActionReply;
    if (r.ok) window.close();
    else setError(r.error);
  };
}

void main().catch((err: unknown) => setError(String((err as Error)?.message ?? err)));

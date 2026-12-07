import { completeMfa, normalizeHubUrl, revokeKey, signIn, type SignInResult } from './sign-in.js';
import { clearSignIn, readSettings, saveSignIn } from './settings.js';
import { statusText } from './status-text.js';
import { watchConnection } from './state-feed.js';
import type { HubConnectionState } from './hub-connection.js';
import type { StateReply } from './messages.js';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const store = chrome.storage.local as never;
let challengeId: string | null = null;

function setError(text: string) {
  $('error').textContent = text;
}

function keyName(): string {
  const ua = navigator.userAgent;
  const os = /Mac OS X/.test(ua) ? 'macOS' : /Windows/.test(ua) ? 'Windows' : 'Linux';
  return `Chrome extension (${os})`;
}

/** Fetching from the Hub needs host access to its origin, asked for on this click. */
async function allowHub(hubUrl: string): Promise<boolean> {
  const origin = `${new URL(hubUrl).origin}/*`;
  return chrome.permissions.request({ origins: [origin] });
}

function renderStatus(state: HubConnectionState) {
  const status = statusText(state);
  $('status').textContent = status.text;
  $('status').className = `status ${status.ok ? 'ok' : 'warn'}`;
}

// Follows the connection while the page is open, so a welcome that arrives
// after sign-in (or a later drop) shows without a reload.
watchConnection(chrome.runtime as never, renderStatus);

async function refresh() {
  const s = await readSettings(store);
  const state = (await chrome.runtime.sendMessage({ type: 'get-state' })) as StateReply;
  renderStatus(state.connection);
  const signedIn = !!s.apiKey;
  $('signin').classList.toggle('hidden', signedIn);
  $('keyBox').classList.toggle('hidden', signedIn);
  $('signout').classList.toggle('hidden', !signedIn);
  if (s.hubUrl) {
    $<HTMLInputElement>('hubUrl').value = s.hubUrl;
    $<HTMLInputElement>('keyHubUrl').value = s.hubUrl;
  }
}

async function finish(result: SignInResult) {
  if (result.ok) {
    await saveSignIn(store, result.key);
    challengeId = null;
    $<HTMLInputElement>('password').value = '';
    $<HTMLInputElement>('code').value = '';
    $('mfa').classList.add('hidden');
    await chrome.runtime.sendMessage({ type: 'settings-changed' });
    setError('');
    await refresh();
    return;
  }
  if (result.mfaRequired) {
    challengeId = result.challengeId;
    $('mfa').classList.remove('hidden');
    $<HTMLInputElement>('code').focus();
    setError('Enter the code from your authenticator app.');
    return;
  }
  setError(result.error);
}

$('signin').addEventListener('submit', (ev) => {
  ev.preventDefault();
  void (async () => {
    setError('');
    const button = $<HTMLButtonElement>('submit');
    button.disabled = true;
    try {
      const hubUrl = normalizeHubUrl($<HTMLInputElement>('hubUrl').value);
      if (!(await allowHub(hubUrl))) {
        setError('Chrome needs access to the Hub address to sign in.');
        return;
      }
      const result = challengeId
        ? await completeMfa(fetch, {
            hubUrl,
            challengeId,
            code: $<HTMLInputElement>('code').value,
            keyName: keyName(),
          })
        : await signIn(fetch, {
            hubUrl,
            identifier: $<HTMLInputElement>('identifier').value,
            password: $<HTMLInputElement>('password').value,
            keyName: keyName(),
          });
      await finish(result);
    } catch (err) {
      setError(String((err as Error)?.message ?? err));
    } finally {
      button.disabled = false;
    }
  })();
});

$('keyForm').addEventListener('submit', (ev) => {
  ev.preventDefault();
  void (async () => {
    try {
      const hubUrl = normalizeHubUrl($<HTMLInputElement>('keyHubUrl').value);
      const apiKey = $<HTMLInputElement>('apiKey').value.trim();
      if (!/^ahub_[A-Za-z0-9_-]{8,}$/.test(apiKey)) {
        setError('That is not a personal API key (they start with ahub_).');
        return;
      }
      await finish({ ok: true, key: { hubUrl, apiKey, keyId: null } });
      $<HTMLInputElement>('apiKey').value = '';
    } catch (err) {
      setError(String((err as Error)?.message ?? err));
    }
  })();
});

$('signout').addEventListener('click', () => {
  void (async () => {
    const s = await readSettings(store);
    if (s.hubUrl && s.apiKey) {
      await revokeKey(fetch, { hubUrl: s.hubUrl, apiKey: s.apiKey, keyId: s.keyId ?? null });
    }
    await clearSignIn(store);
    await chrome.runtime.sendMessage({ type: 'settings-changed' });
    await refresh();
  })();
});

void refresh();

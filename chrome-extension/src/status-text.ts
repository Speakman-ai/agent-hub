import type { HubConnectionState } from './hub-connection.js';

/** One line for the popup and options page. */
export function statusText(s: HubConnectionState): { text: string; ok: boolean } {
  switch (s.state) {
    case 'signed_out':
      return { text: 'Not signed in. Open Settings to sign in to your Agent Hub.', ok: false };
    case 'connecting':
      return { text: `Connecting to ${hostOf(s.hubUrl)}…`, ok: false };
    case 'connected':
      return { text: `Connected to ${hostOf(s.hubUrl)}.`, ok: true };
    case 'offline':
      return {
        text: `Not connected to ${hostOf(s.hubUrl)}: ${s.reason}${
          s.retryInMs !== null ? ` Retrying in ${Math.ceil(s.retryInMs / 1000)} s.` : ''
        }`,
        ok: false,
      };
  }
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

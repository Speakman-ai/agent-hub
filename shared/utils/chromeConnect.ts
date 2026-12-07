/**
 * The "Connect your Chrome" card: an agent's `chrome` op `connect` parks its
 * turn until the session owner's Chrome extension dials in to the Hub, or the
 * owner cancels. Shared by the server, web (also rendered in Electron) and
 * mobile so the wire shape and the install copy stay in one place.
 */

export const CHROME_CONNECT_REQUESTED_EVENT = 'chrome_connect_requested';
export const CHROME_CONNECT_RESOLVED_EVENT = 'chrome_connect_resolved';

export const CHROME_CONNECT_WS_EVENTS: ReadonlySet<string> = new Set([
  CHROME_CONNECT_REQUESTED_EVENT,
  CHROME_CONNECT_RESOLVED_EVENT,
]);

export const CHROME_CONNECT_REASON_MAX_CHARS = 500;

export type ChromeConnectOutcome = 'connected' | 'cancelled' | 'timeout' | 'aborted';

/** A turn waiting for the owner's Chrome, as clients see it. */
export interface ChromeConnectRequestWire {
  requestId: string;
  sessionId: string;
  reason: string;
  requestedAt: number;
  expiresAt: number;
}

/** `GET /api/sessions/:sessionId/chrome-connect`. */
export interface ChromeConnectStateWire {
  request: ChromeConnectRequestWire | null;
  /** Whether the caller has a Chrome connected to this Hub right now. */
  connected: boolean;
  /** The Hub's public address when configured; clients fall back to their own. */
  hubUrl: string | null;
}

/**
 * Where to load the extension from. The Web Store listing does not exist
 * yet; when it does, set its URL here and the cards show it as the first step.
 */
export const CHROME_WEB_STORE_URL: string | null = null;

/** Install and sign-in steps the card lists, in order. */
export function chromeConnectSteps(hubUrl: string, webStoreUrl = CHROME_WEB_STORE_URL): string[] {
  const install = webStoreUrl
    ? [`Install Agent Hub for Chrome from the Chrome Web Store: ${webStoreUrl}`]
    : [
        'Build the extension: run `npm run build:chrome-extension` in the Agent Hub repo (output in chrome-extension/dist).',
        'Open chrome://extensions, turn on Developer mode, click Load unpacked and pick the chrome-extension/dist folder.',
      ];
  return [
    ...install,
    `Open the extension's options, enter this Hub's address (${hubUrl}) and sign in with your Agent Hub account.`,
    'Leave Chrome open. This card closes and the agent continues once your Chrome connects.',
  ];
}

/** Hub address shown on the card: the server's public URL, else the client's own origin. */
export function chromeConnectHubUrl(
  state: Pick<ChromeConnectStateWire, 'hubUrl'> | null,
  fallback: string,
): string {
  const raw = state?.hubUrl?.trim() || fallback;
  return raw.replace(/\/+$/, '').replace(/\/api$/, '');
}

/**
 * Whether a failed card read means there is nothing to show for this caller
 * (signed out, not the owner, no such session, an older server without the
 * route), as opposed to a passing network or server failure, after which the
 * card stays and the read is retried.
 */
export function isTerminalChromeConnectError(err: unknown): boolean {
  const status = (err as { status?: unknown } | null)?.status;
  return status === 401 || status === 403 || status === 404;
}

/**
 * What a Connect your Chrome card shows for the session it is mounted on.
 * Every change goes through `reduceChromeConnectCard`, and every action names
 * the session (and request) it is about, so a late answer for another session
 * or an ended request can never change what is shown.
 */
export interface ChromeConnectCardState {
  sessionId: string | null;
  data: ChromeConnectStateWire | null;
  /** The last read failed for a passing reason; keep showing and retry. */
  retrying: boolean;
  /** Requests known to have ended; a late read cannot bring their card back. */
  ended: readonly string[];
}

export type ChromeConnectCardAction =
  | { type: 'session'; sessionId: string | null }
  | { type: 'loaded'; sessionId: string; data: ChromeConnectStateWire }
  | { type: 'failed'; sessionId: string; terminal: boolean }
  | { type: 'ended'; sessionId: string; requestId: string };

const ENDED_KEEP = 50;

export const INITIAL_CHROME_CONNECT_CARD: ChromeConnectCardState = {
  sessionId: null,
  data: null,
  retrying: false,
  ended: [],
};

export function reduceChromeConnectCard(
  state: ChromeConnectCardState,
  action: ChromeConnectCardAction,
): ChromeConnectCardState {
  switch (action.type) {
    case 'session':
      if (action.sessionId === state.sessionId) return state;
      return { ...state, sessionId: action.sessionId, data: null, retrying: false };
    case 'loaded': {
      if (action.sessionId !== state.sessionId) return state;
      const req = action.data.request;
      const request = req && !state.ended.includes(req.requestId) ? req : null;
      return { ...state, data: { ...action.data, request }, retrying: false };
    }
    case 'failed':
      if (action.sessionId !== state.sessionId) return state;
      return action.terminal
        ? { ...state, data: null, retrying: false }
        : { ...state, retrying: true };
    case 'ended': {
      const ended = state.ended.includes(action.requestId)
        ? state.ended
        : [...state.ended, action.requestId].slice(-ENDED_KEEP);
      const shown =
        action.sessionId === state.sessionId && state.data?.request?.requestId === action.requestId;
      return {
        ...state,
        ended,
        data: shown && state.data ? { ...state.data, request: null } : state.data,
      };
    }
    default:
      return state;
  }
}

/** Whether the card should keep rereading the server: a wait is shown, or a read failed. */
export function chromeConnectCardPolls(state: ChromeConnectCardState): boolean {
  return !!state.data?.request || state.retrying;
}

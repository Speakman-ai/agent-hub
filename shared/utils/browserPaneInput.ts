/**
 * Shared by the web and mobile Agent browser panes.
 *
 * The pane renders a downscaled JPEG of the agent's Chromium; input has to be
 * mapped back into the Chromium viewport's CSS-pixel space before it is sent
 * over `/api/sessions/:id/browser/ws`.
 */

export type BrowserPaneStatus = 'connecting' | 'waiting' | 'live' | 'closed' | 'error';

/** What the live pane is mirroring: one of the agent's Chromiums, or its desktop computer. */
export type BrowserPaneSurface = 'web' | 'preview' | 'script' | 'desktop';

export interface BrowserPaneFrame {
  data: string;
  /** Image type of `data`; absent means JPEG. */
  mime?: string;
  width: number;
  height: number;
  viewportWidth: number;
  viewportHeight: number;
  url: string | null;
}

export interface BrowserPaneViewport {
  width: number;
  height: number;
}

/**
 * Map a pointer position inside the rendered image (px, relative to the image
 * box) to Chromium viewport coordinates. Returns null when the geometry is
 * unknown (no frame yet / zero-size box) so callers can drop the event.
 */
export function mapPointerToViewport(
  point: { x: number; y: number },
  rendered: { width: number; height: number },
  viewport: BrowserPaneViewport | null | undefined,
): { x: number; y: number } | null {
  if (!viewport || viewport.width <= 0 || viewport.height <= 0) return null;
  if (rendered.width <= 0 || rendered.height <= 0) return null;
  const x = (point.x / rendered.width) * viewport.width;
  const y = (point.y / rendered.height) * viewport.height;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return {
    x: Math.round(Math.min(viewport.width, Math.max(0, x)) * 100) / 100,
    y: Math.round(Math.min(viewport.height, Math.max(0, y)) * 100) / 100,
  };
}

/** Size the frame image should render at inside a box, preserving aspect. */
export function fitFrameInBox(
  frame: { width: number; height: number } | null | undefined,
  box: { width: number; height: number },
): { width: number; height: number } {
  if (!frame || frame.width <= 0 || frame.height <= 0 || box.width <= 0 || box.height <= 0) {
    return { width: 0, height: 0 };
  }
  const scale = Math.min(box.width / frame.width, box.height / frame.height, 1);
  return {
    width: Math.floor(frame.width * scale),
    height: Math.floor(frame.height * scale),
  };
}

/** Keys the pane forwards as named presses (everything else must be a single printable char). */
const NAMED_KEYS = new Set([
  'Enter',
  'Backspace',
  'Delete',
  'Tab',
  'Escape',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'PageUp',
  'PageDown',
  'Insert',
  'F1',
  'F2',
  'F3',
  'F4',
  'F5',
  'F6',
  'F7',
  'F8',
  'F9',
  'F10',
  'F11',
  'F12',
  ' ',
]);

export interface DomKeyLike {
  key: string;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  isComposing?: boolean;
}

/**
 * Translate a DOM keydown into a `key` input frame, or null when the key
 * should be left to the host page (browser shortcuts like Ctrl+L, IME
 * composition, lone modifier presses).
 */
export function keyInputFromDomEvent(
  ev: DomKeyLike,
): { kind: 'key'; type: 'press'; key: string; modifiers?: Record<string, boolean> } | null {
  if (ev.isComposing) return null;
  const key = ev.key;
  if (!key) return null;
  if (key === 'Shift' || key === 'Control' || key === 'Alt' || key === 'Meta') return null;
  const printable = key.length === 1;
  if (!printable && !NAMED_KEYS.has(key)) return null;
  // Browser-owned chords stay with the user's own browser.
  if ((ev.ctrlKey || ev.metaKey) && /^[lLtTnNwWrR]$/.test(key)) return null;
  const modifiers: Record<string, boolean> = {};
  if (ev.altKey) modifiers.alt = true;
  if (ev.ctrlKey) modifiers.ctrl = true;
  if (ev.metaKey) modifiers.meta = true;
  if (ev.shiftKey && !printable) modifiers.shift = true;
  return {
    kind: 'key',
    type: 'press',
    key,
    ...(Object.keys(modifiers).length ? { modifiers } : {}),
  };
}

/** Human-readable label for the pane header. */
export function browserPaneStatusLabel(status: BrowserPaneStatus): string {
  switch (status) {
    case 'connecting':
      return 'Connecting…';
    case 'waiting':
      return 'Waiting for the agent to open a browser';
    case 'live':
      return 'Live';
    case 'closed':
      return 'Browser closed';
    case 'error':
      return 'Connection error';
    default: {
      const _exhaustive: never = status;
      return _exhaustive;
    }
  }
}

export function parseBrowserPaneSurface(raw: unknown): BrowserPaneSurface | null {
  return raw === 'preview' || raw === 'web' || raw === 'script' || raw === 'desktop' ? raw : null;
}

/**
 * Whether the frame on screen may stay up after a `state` message. Only when
 * the pane is still live on the same surface: on a switch (say browser to
 * desktop) the old image would sit under the new badge until the first frame
 * of the new surface arrives, which can take a whole agent op.
 */
export function browserPaneStateKeepsFrame(
  prevSurface: BrowserPaneSurface | null,
  status: unknown,
  nextSurface: BrowserPaneSurface | null,
): boolean {
  return status === 'live' && prevSurface === nextSurface;
}

/** Badge copy for the live surface; hidden while waiting. */
export function browserPaneSurfaceBadge(surface: BrowserPaneSurface | null): string | null {
  if (surface === 'preview') return 'preview';
  if (surface === 'web') return 'public web';
  if (surface === 'script') return 'script';
  if (surface === 'desktop') return 'desktop';
  return null;
}

/** Badge tooltip / accessibility label for the live surface. */
export function browserPaneSurfaceDescription(surface: BrowserPaneSurface | null): string | null {
  if (surface === 'preview') return "The agent's preview-drive browser, pinned to the running app";
  if (surface === 'web') return "The agent's public-internet browser, not the iframe preview";
  if (surface === 'script') return "The browser the agent's own Playwright scripts run in";
  if (surface === 'desktop') return "The agent's Linux desktop computer";
  return null;
}

/**
 * The desktop has no page URL, and the agent's script decides where the
 * script browser goes, so neither gets a URL bar.
 */
export function browserPaneHasUrlBar(surface: BrowserPaneSurface | null): boolean {
  return surface !== 'desktop' && surface !== 'script';
}

/** `src` for a frame image; JPEG unless the server said otherwise. */
export function browserPaneFrameSrc(frame: Pick<BrowserPaneFrame, 'data' | 'mime'>): string {
  const mime = frame.mime === 'image/png' ? 'image/png' : 'image/jpeg';
  return `data:${mime};base64,${frame.data}`;
}

export function parseBrowserPaneFrameMime(raw: unknown): 'image/png' | undefined {
  return raw === 'image/png' ? raw : undefined;
}

export const BROWSER_PANE_WAITING_HINT =
  'The pane goes live the moment the agent runs a browser, preview or desktop action.';

/** Normalise a URL-bar submission the way a browser would (bare host → https). */
export function normalizeUrlBarInput(raw: string): string | null {
  const t = raw.trim();
  if (!t) return null;
  if (/^https?:\/\//i.test(t)) return t;
  // Another explicit scheme (`ftp://`, `mailto:`) is passed through so the
  // server refuses it with its own message; `host:port` is NOT a scheme.
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(t) || /^[a-z][a-z0-9+.-]*:(?!\d)/i.test(t)) return t;
  return `https://${t}`;
}

/** An open sign-in handoff, from the pane socket's `login_request` frame. */
export interface BrowserPaneLoginRequest {
  requestId: string;
  domain: string;
  reason: string;
  expiresAt: number | null;
  /** The session owner's Chrome extension is connected (Use my Chrome instead is enabled). */
  chromeConnected: boolean;
}

/** Validate a `login_request` frame's `request`; null clears the banner. */
export function parseBrowserPaneLoginRequest(raw: unknown): BrowserPaneLoginRequest | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.requestId !== 'string' || !r.requestId) return null;
  if (typeof r.domain !== 'string' || !r.domain) return null;
  return {
    requestId: r.requestId,
    domain: r.domain,
    reason: typeof r.reason === 'string' ? r.reason : '',
    expiresAt: typeof r.expiresAt === 'number' ? r.expiresAt : null,
    chromeConnected: r.chromeConnected === true,
  };
}

export function browserLoginBannerTitle(req: BrowserPaneLoginRequest): string {
  return `The agent needs you to sign in to ${req.domain}`;
}

export const BROWSER_LOGIN_BANNER_HINT =
  'Sign in here, finish any 2FA, CAPTCHA or payment step, then click Done. The agent never sees what you type.';

export const BROWSER_LOGIN_USE_CHROME_LABEL = 'Use my Chrome instead';

/** Under the button while it is disabled. */
export const BROWSER_LOGIN_USE_CHROME_HINT =
  'Connect Agent Hub for Chrome to let the agent continue in your own Chrome, where you are usually already signed in.';

/** Pane socket frame type for each sign-in card answer. */
export type BrowserLoginAnswerFrame = 'login_done' | 'login_cancel' | 'login_use_chrome';

/** Whether the Use my Chrome instead button can be pressed right now. */
export function browserLoginUseChromeEnabled(
  req: BrowserPaneLoginRequest | null,
  answering: boolean,
): boolean {
  return !!req && req.chromeConnected && !answering;
}

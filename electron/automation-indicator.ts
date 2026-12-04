/**
 * Shows the person at the machine which automated turns run here, wherever
 * they are looking:
 *
 * - a tray (menu bar on macOS) item that exists only while turns run, with
 *   the automation menu (each turn's source, elapsed time, Open session and
 *   Stop, and the per-Hub switch);
 * - the same menu under the app menu's Automation entry, always present, so
 *   the switch is reachable from a Hub page or a Code mode window too;
 * - on Linux, where some desktops show no tray icon, a banner in each app
 *   window that points at that menu;
 * - a status bar item in the session's Code mode window, through the editor
 *   bridge.
 *
 * Electron objects come in through deps so tests run without Electron.
 */
import type { AutomatedTurnState } from './code-mode-editor-protocol.js';
import {
  automatedTurnSourceLabel,
  automationMenuModel,
  automationSummary,
  type AutomatedTurn,
  type AutomationHub,
  type AutomationMenuEntry,
} from './automated-turns.js';

export interface TrayLike {
  setToolTip(text: string): void;
  setContextMenu(menu: unknown): void;
  destroy(): void;
}

export interface AutomationIndicatorDeps {
  turns(): AutomatedTurn[];
  hubs(): AutomationHub[];
  now?: () => number;
  /** Null when the platform cannot show a tray item. */
  createTray(): TrayLike | null;
  /** Build a native menu from the model; the tray and app menu each get their own. */
  buildMenu(entries: AutomationMenuEntry[]): unknown;
  /** The app menu's Automation entry changed; rebuild the app menu with these entries. */
  setAppMenuEntries(entries: AutomationMenuEntry[]): void;
  /** Window banner text, or null to hide it. Only called when `useBanner`. */
  showBanner?(text: string | null): void;
  useBanner?: boolean;
  /** Sessions with an open Code mode window. */
  codeModeSessions?(): string[];
  /** Push the session's automated turn to its Code mode window. */
  pushToCodeMode?(sessionId: string, state: AutomatedTurnState | null): void;
  setInterval?: (fn: () => void, ms: number) => unknown;
  clearInterval?: (handle: unknown) => void;
  /** How often the elapsed times refresh while turns run. */
  tickMs?: number;
}

/** The automated turn to show for a session's Code mode window. */
export function codeModeTurnState(
  turns: AutomatedTurn[],
  sessionId: string,
): AutomatedTurnState | null {
  const turn = turns.find((t) => t.sessionId === sessionId);
  return turn
    ? {
        source: automatedTurnSourceLabel(turn.source),
        startedAt: turn.startedAt,
        stopping: turn.stopping,
      }
    : null;
}

export function createAutomationIndicator(deps: AutomationIndicatorDeps) {
  const now = deps.now ?? Date.now;
  const setI = deps.setInterval ?? ((fn: () => void, ms: number) => setInterval(fn, ms));
  const clearI =
    deps.clearInterval ?? ((h: unknown) => clearInterval(h as ReturnType<typeof setInterval>));
  let tray: TrayLike | null = null;
  let ticker: unknown = null;
  let banner: string | null = null;
  // What each Code mode window was last told, so only changes are pushed.
  const pushed = new Map<string, string>();

  function pushCodeMode(turns: AutomatedTurn[], force: string | null = null) {
    if (!deps.pushToCodeMode || !deps.codeModeSessions) return;
    const open = new Set(deps.codeModeSessions());
    for (const sessionId of [...pushed.keys()]) if (!open.has(sessionId)) pushed.delete(sessionId);
    for (const sessionId of open) {
      const state = codeModeTurnState(turns, sessionId);
      const key = JSON.stringify(state);
      if (sessionId !== force && (pushed.get(sessionId) ?? 'null') === key) continue;
      pushed.set(sessionId, key);
      deps.pushToCodeMode(sessionId, state);
    }
  }

  function refresh() {
    const turns = deps.turns();
    const entries = automationMenuModel({ turns, hubs: deps.hubs(), now: now() });
    deps.setAppMenuEntries(entries);

    const summary = automationSummary(turns);
    if (summary) {
      if (!tray) tray = deps.createTray();
      tray?.setToolTip(summary);
      tray?.setContextMenu(deps.buildMenu(entries));
      if (!ticker) ticker = setI(refresh, deps.tickMs ?? 30_000);
    } else {
      tray?.destroy();
      tray = null;
      if (ticker) clearI(ticker);
      ticker = null;
    }

    if (deps.useBanner && deps.showBanner) {
      const text = summary ? `${summary}. Stop it from the Automation menu.` : null;
      if (text !== banner) {
        banner = text;
        deps.showBanner(text);
      }
    }
    pushCodeMode(turns);
  }

  return {
    refresh,
    /** A Code mode window's extension (re)connected: send it the current state. */
    replay(sessionId: string) {
      pushCodeMode(deps.turns(), sessionId);
    },
    bannerText: () => banner,
    dispose() {
      tray?.destroy();
      tray = null;
      if (ticker) clearI(ticker);
      ticker = null;
    },
  };
}

export type AutomationIndicator = ReturnType<typeof createAutomationIndicator>;

export interface BannerTarget {
  isDestroyed(): boolean;
  send(channel: string, text: string | null): void;
}

/**
 * Every window whose preload asked for the banner (the main window, and a
 * local UI window opened for Settings, Remote Hubs) gets each later change,
 * including the clear when the last turn ends.
 */
export function createBannerSubscribers(channel: string) {
  const targets = new Set<BannerTarget>();
  return {
    add(target: BannerTarget) {
      targets.add(target);
    },
    broadcast(text: string | null) {
      for (const target of [...targets]) {
        if (target.isDestroyed()) {
          targets.delete(target);
          continue;
        }
        target.send(channel, text);
      }
    },
    size: () => targets.size,
  };
}

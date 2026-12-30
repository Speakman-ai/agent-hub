/**
 * Automated turns running on this computer: what started them, for how long,
 * and the menu the person at the machine uses to stop them or turn automation
 * off for a Hub.
 *
 * Main feeds the tracker from the desktop runner (a `turn` frame carrying
 * `automation` starts an entry; `turn-done`, `turn-error` or the Hub
 * connection closing ends it). Turns the owner typed are never listed. The
 * menu model is plain data so the tray, the app menu and tests share it.
 */
import type { DesktopTurnSourceKind } from '../shared/utils/desktopRunnerProtocol.js';
import { normalizeRemoteBase } from './remote-connection-probe.js';

const SOURCE_LABELS: Record<DesktopTurnSourceKind, string> = {
  mode: 'Session mode',
  poller: 'Poller',
  'epic-manager': 'Epic manager',
  'phase-dispatch': 'Epic phase',
  'finalize-automation': 'Finalize fix',
  reviewer: 'Review',
  'hub-relay': 'Hub assistant',
  'approval-answer': 'Approval answer',
};

/** What started an automated turn, in plain words. */
export function automatedTurnSourceLabel(kind: DesktopTurnSourceKind | string): string {
  return SOURCE_LABELS[kind as DesktopTurnSourceKind] ?? 'Automation';
}

export interface AutomatedTurn {
  hubUrl: string;
  turnId: string;
  sessionId: string;
  sessionName: string | null;
  remoteProjectId: string;
  agentId: string;
  source: DesktopTurnSourceKind;
  startedAt: number;
  /** The person pressed Stop; the turn is ending. */
  stopping: boolean;
}

export interface AutomatedTurnTracker {
  start(turn: Omit<AutomatedTurn, 'startedAt' | 'stopping'>): void;
  /** The turn ended (done, error or refused). True when it was tracked. */
  end(hubUrl: string, turnId: string): boolean;
  /** The Hub connection closed; its turns are cancelled on this machine. */
  hubClosed(hubUrl: string): void;
  /** Stop was delivered (true), or its delivery failed and Stop is offered again (false). */
  setStopping(hubUrl: string, turnId: string, stopping: boolean): AutomatedTurn | null;
  get(hubUrl: string, turnId: string): AutomatedTurn | null;
  /** Running turns, oldest first. */
  list(): AutomatedTurn[];
  forSession(sessionId: string): AutomatedTurn | null;
}

export function createAutomatedTurnTracker(
  opts: { now?: () => number; onChange?: () => void } = {},
): AutomatedTurnTracker {
  const now = opts.now ?? Date.now;
  const turns = new Map<string, AutomatedTurn>();
  const key = (hubUrl: string, turnId: string) => `${hubUrl}\n${turnId}`;
  const changed = () => opts.onChange?.();

  return {
    start(turn) {
      turns.set(key(turn.hubUrl, turn.turnId), { ...turn, startedAt: now(), stopping: false });
      changed();
    },
    end(hubUrl, turnId) {
      const had = turns.delete(key(hubUrl, turnId));
      if (had) changed();
      return had;
    },
    hubClosed(hubUrl) {
      let any = false;
      for (const [k, t] of turns) {
        if (t.hubUrl === hubUrl) {
          turns.delete(k);
          any = true;
        }
      }
      if (any) changed();
    },
    setStopping(hubUrl, turnId, stopping) {
      const t = turns.get(key(hubUrl, turnId));
      if (!t) return null;
      if (t.stopping !== stopping) {
        t.stopping = stopping;
        changed();
      }
      return { ...t };
    },
    get(hubUrl, turnId) {
      const t = turns.get(key(hubUrl, turnId));
      return t ? { ...t } : null;
    },
    list() {
      return [...turns.values()].sort((a, b) => a.startedAt - b.startedAt).map((t) => ({ ...t }));
    },
    forSession(sessionId) {
      let found: AutomatedTurn | null = null;
      for (const t of turns.values()) {
        if (t.sessionId === sessionId && (!found || t.startedAt < found.startedAt)) found = t;
      }
      return found ? { ...found } : null;
    },
  };
}

export function hubHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** `less than a minute`, `5 min`, `1 h 20 min`. */
export function formatElapsed(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return 'less than a minute';
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours} h ${rest} min` : `${hours} h`;
}

/** The web client's chat route for a session on its Hub. */
export function hubSessionUrl(
  turn: Pick<AutomatedTurn, 'hubUrl' | 'sessionId' | 'remoteProjectId' | 'agentId'>,
): string | null {
  const base = normalizeRemoteBase(turn.hubUrl);
  if (!base) return null;
  const params = new URLSearchParams({
    project: turn.remoteProjectId,
    session: turn.sessionId,
    agent: turn.agentId,
  });
  return `${base}/#/chat?${params.toString()}`;
}

export type AutomationAction =
  | { kind: 'stop'; hubUrl: string; turnId: string }
  | { kind: 'open'; hubUrl: string; turnId: string }
  | { kind: 'set-automated'; hubUrl: string; allowed: boolean }
  | { kind: 'open-settings' };

export interface AutomationMenuEntry {
  label?: string;
  type?: 'separator';
  enabled?: boolean;
  action?: AutomationAction;
  submenu?: AutomationMenuEntry[];
}

export interface AutomationHub {
  url: string;
  /** Local sessions are allowed for this Hub on this computer. */
  localSessions: boolean;
  automatedTurns: boolean;
}

export function sessionLabel(turn: Pick<AutomatedTurn, 'sessionName' | 'sessionId'>): string {
  return turn.sessionName || `Session ${turn.sessionId.slice(0, 8)}`;
}

/** Tray tooltip and banner text: what runs, in one line. */
export function automationSummary(turns: AutomatedTurn[]): string | null {
  if (turns.length === 0) return null;
  if (turns.length === 1) {
    const t = turns[0];
    return `Automated turn running on this computer: ${sessionLabel(t)} (${automatedTurnSourceLabel(t.source)}, ${hubHost(t.hubUrl)})`;
  }
  return `${turns.length} automated turns running on this computer`;
}

/**
 * The menu for the tray item and the app's Automation menu: each running
 * turn with Open session and Stop, then the switch for each Hub that may run
 * local sessions here.
 */
export function automationMenuModel(input: {
  turns: AutomatedTurn[];
  hubs: AutomationHub[];
  now: number;
}): AutomationMenuEntry[] {
  const entries: AutomationMenuEntry[] = [];
  if (input.turns.length === 0) {
    entries.push({ label: 'No automated turns running', enabled: false });
  }
  for (const t of input.turns) {
    const source = automatedTurnSourceLabel(t.source);
    entries.push({
      label: `${sessionLabel(t)} (${source})`,
      submenu: [
        {
          label: `${source} on ${hubHost(t.hubUrl)}, running ${formatElapsed(input.now - t.startedAt)}`,
          enabled: false,
        },
        { label: 'Open session', action: { kind: 'open', hubUrl: t.hubUrl, turnId: t.turnId } },
        t.stopping
          ? { label: 'Stopping', enabled: false }
          : { label: 'Stop', action: { kind: 'stop', hubUrl: t.hubUrl, turnId: t.turnId } },
      ],
    });
  }
  const hubs = input.hubs.filter((h) => h.localSessions);
  if (hubs.length > 0) entries.push({ type: 'separator' });
  for (const hub of hubs) {
    const host = hubHost(hub.url);
    if (hub.automatedTurns) {
      entries.push({
        label: `Turn off automated turns for ${host}`,
        action: { kind: 'set-automated', hubUrl: hub.url, allowed: false },
      });
      continue;
    }
    entries.push({
      label: `Turn on automated turns for ${host}`,
      action: { kind: 'set-automated', hubUrl: hub.url, allowed: true },
    });
    if (input.turns.some((t) => t.hubUrl === hub.url)) {
      entries.push({
        label: `Automated turns are off for ${host}. Running turns finish unless you stop them.`,
        enabled: false,
      });
    }
  }
  entries.push({ type: 'separator' });
  entries.push({ label: 'Remote Hubs settings', action: { kind: 'open-settings' } });
  return entries;
}

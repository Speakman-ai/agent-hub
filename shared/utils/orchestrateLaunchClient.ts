/**
 * Client view of Orchestrate Auto start, shared by web and mobile.
 *
 * The server is the only source of truth: it holds each chat's Default build
 * and Auto start setting, runs the forward-card countdowns, and keeps cancels.
 * This module only mirrors what the server reports (a load, a save's
 * response, WebSocket events) and makes the three calls the UI needs. It
 * keeps nothing in device storage and queues nothing: a failed save or
 * cancel rejects, and the caller shows the error.
 */
import type { SessionForwardMode } from './extractForwardBlocks.js';
import {
  parseSessionForwardDispatchKey,
  sessionForwardDispatchKey,
} from './sessionForwardDispatchKey.js';

/** How long the server waits after a turn before starting its forward cards. */
export const ORCHESTRATE_AUTO_START_SECONDS = 30;

export const ORCHESTRATE_LAUNCH_UPDATED_EVENT = 'orchestrate_launch_updated';
export const ORCHESTRATE_AUTO_START_SCHEDULED_EVENT = 'orchestrate_auto_start_scheduled';
/** A forward card started a session, by a press or by the server's countdown. */
export const SESSION_FORWARD_STARTED_EVENT = 'session_forward_started';
/** A server countdown ended without starting its card (failed, ineligible, or Auto start off). */
export const ORCHESTRATE_AUTO_START_ENDED_EVENT = 'orchestrate_auto_start_ended';
export const ORCHESTRATE_AUTO_START_CANCELLED_EVENT = 'orchestrate_auto_start_cancelled';

/**
 * Card copy while the server holds a forward card instead of starting it,
 * for example because its epic already runs as many workers as it allows.
 */
export function forwardWaitingLabel(reason: string): string {
  const detail = reason.trim().replace(/[.\s]+$/, '');
  const prefix = detail ? `Queued: ${detail}.` : 'Queued.';
  return `${prefix} It starts on its own when a worker slot opens.`;
}

export interface OrchestrateLaunchSettingsView {
  mode: SessionForwardMode;
  autoStart: boolean;
  /** Server save counter; a lower one is older and ignored. */
  revision: number;
}

export interface ServerStartedForward {
  sessionId: string;
  agentId: string;
  name: string;
  mode: string;
}

export interface ForwardCardRef {
  messageId: string | number;
  forwardId: string;
  occurrence: number;
}

/** Cancel request body: `dismissed` closes the card on every device too. */
export type ForwardCardCancel = ForwardCardRef & { dismissed?: boolean };

export interface OrchestrateLaunchSnapshot {
  settings: { mode: SessionForwardMode; autoStart: boolean; revision: number };
  launched?: Array<ServerStartedForward & { dispatchKey: string }>;
  cancelled?: string[];
  /** Cards the person dismissed; every client hides them. */
  dismissed?: string[];
  pending?: Array<{ dispatchKey: string; remainingMs: number; waiting?: string }>;
  /** Per kanban card, the level the chat's epic starts its worker at; null outside an epic. */
  epicWorkerModes?: Record<string, string> | null;
  /** Where the chat's epic runs its workers; null outside an epic. */
  epicRunTarget?: EpicWorkerRunTarget | null;
}

/** Where an epic's workers run, as the forward card shows it. */
export type EpicWorkerRunTarget =
  | { kind: 'cloud' }
  | { kind: 'desktop'; machineId: string; machineName: string | null };

function epicRunTargetFrom(raw: unknown): EpicWorkerRunTarget | null {
  if (!raw || typeof raw !== 'object') return null;
  const v = raw as Record<string, unknown>;
  if (v.kind === 'cloud') return { kind: 'cloud' };
  if (v.kind === 'desktop' && typeof v.machineId === 'string' && v.machineId) {
    return {
      kind: 'desktop',
      machineId: v.machineId,
      machineName: typeof v.machineName === 'string' ? v.machineName : null,
    };
  }
  return null;
}

export interface OrchestrateLaunchApi {
  getOrchestrateLaunch(sessionId: string): Promise<OrchestrateLaunchSnapshot>;
  putOrchestrateLaunch(
    sessionId: string,
    patch: { mode?: SessionForwardMode; autoStart?: boolean },
  ): Promise<{ settings?: OrchestrateLaunchSnapshot['settings'] }>;
  cancelOrchestrateAutoStart(sessionId: string, card: ForwardCardCancel): Promise<unknown>;
}

type UseSyncExternalStore = <T>(
  subscribe: (listener: () => void) => () => void,
  getSnapshot: () => T,
  getServerSnapshot?: () => T,
) => T;

const BUILD_MODES: readonly SessionForwardMode[] = ['manual', 'review', 'push', 'merge'];

function epicModesFrom(raw: unknown): Map<string, SessionForwardMode> | null {
  if (!raw || typeof raw !== 'object') return null;
  const modes = new Map<string, SessionForwardMode>();
  for (const [cardId, mode] of Object.entries(raw as Record<string, unknown>)) {
    if (BUILD_MODES.includes(mode as SessionForwardMode)) {
      modes.set(cardId, mode as SessionForwardMode);
    }
  }
  return modes;
}

function settingsFrom(raw: unknown): OrchestrateLaunchSettingsView | null {
  const value = raw as { mode?: unknown; autoStart?: unknown; revision?: unknown } | null;
  if (!value || typeof value.revision !== 'number') return null;
  const mode = BUILD_MODES.includes(value.mode as SessionForwardMode)
    ? (value.mode as SessionForwardMode)
    : 'manual';
  return { mode, autoStart: value.autoStart === true, revision: value.revision };
}

export function createOrchestrateLaunchClient(deps: {
  api: OrchestrateLaunchApi;
  useSyncExternalStore: UseSyncExternalStore;
  now?: () => number;
}) {
  const { api, useSyncExternalStore } = deps;
  const now = deps.now ?? (() => Date.now());
  const settings = new Map<string, OrchestrateLaunchSettingsView>();
  // Per chat that manages an epic: card id to the level its worker starts at.
  const epicModes = new Map<string, Map<string, SessionForwardMode>>();
  // Per chat that manages an epic: where the epic's workers run.
  const epicTargets = new Map<string, EpicWorkerRunTarget>();
  const epicCardsRequested = new Set<string>();
  const started = new Map<string, ServerStartedForward>();
  const cancelled = new Set<string>();
  const dismissed = new Set<string>();
  // Chats whose launch state a forward card asked for and that loaded, or are loading.
  const ensured = new Set<string>();
  // Every chat a forward card asked for, kept even when the load failed, so a
  // reconnect retries it.
  const requested = new Set<string>();
  // When the server will start each card, on this device's clock.
  const deadlines = new Map<string, number>();
  // Why the server is retrying a card instead of counting down to its start.
  const waiting = new Map<string, string>();
  const loads = new Map<string, Promise<void>>();
  // Countdowns changed by WebSocket events while a load of their chat is in
  // flight, per chat. Events arrive in the order the server sent them, so
  // each is at least as new as the load's answer, which must not overwrite
  // them. Countdowns change only through their own per-card events (the
  // server sends an ended event for each one it stops, including when Auto
  // start is turned off); settings changes never touch them here.
  const touchedDuringLoad = new Map<string, Set<string>>();
  const noteTouched = (sessionId: string | null | undefined, key: string) => {
    if (sessionId) touchedDuringLoad.get(sessionId)?.add(key);
  };
  // Chats in Orchestrate right now; cards only count down there.
  const orchestrating = new Set<string>();
  const listeners = new Map<string, Set<() => void>>();

  const notify = (key: string) => {
    for (const listener of [...(listeners.get(key) ?? [])]) listener();
  };
  const subscribe = (key: string | null, listener: () => void) => {
    if (!key) return () => {};
    const group = listeners.get(key) ?? new Set();
    group.add(listener);
    listeners.set(key, group);
    return () => {
      group.delete(listener);
      if (group.size === 0) listeners.delete(key);
    };
  };
  const settingsKey = (sessionId: string) => `settings:${sessionId}`;
  const epicKey = (sessionId: string) => `epic:${sessionId}`;
  const epicModeFor = (
    sessionId: string | null | undefined,
    cardId: string | null | undefined,
  ): SessionForwardMode | null =>
    sessionId && cardId ? (epicModes.get(sessionId)?.get(cardId) ?? null) : null;

  /** Keep a server value unless one with a newer revision is already held. */
  function applySettings(sessionId: string, raw: unknown): void {
    const next = settingsFrom(raw);
    if (!next) return;
    const held = settings.get(sessionId);
    if (held && held.revision >= next.revision) return;
    settings.set(sessionId, next);
    notify(settingsKey(sessionId));
  }

  function dropCountdown(dispatchKey: string): void {
    waiting.delete(dispatchKey);
    if (dispatchKey && deadlines.delete(dispatchKey)) notify(dispatchKey);
  }

  /** Drop the chat's countdowns except the ones listed. */
  function dropCountdowns(sessionId: string, keep: ReadonlySet<string>): void {
    const prefix = `session-forward:${sessionId}:`;
    for (const key of [...deadlines.keys()]) {
      if (key.startsWith(prefix) && !keep.has(key)) dropCountdown(key);
    }
  }

  function markStarted(dispatchKey: string, record: ServerStartedForward): void {
    if (!dispatchKey || !record?.sessionId) return;
    started.set(dispatchKey, record);
    deadlines.delete(dispatchKey);
    waiting.delete(dispatchKey);
    notify(dispatchKey);
  }

  function markCancelled(dispatchKey: string, isDismissed = false): void {
    if (!dispatchKey) return;
    cancelled.add(dispatchKey);
    if (isDismissed) dismissed.add(dispatchKey);
    deadlines.delete(dispatchKey);
    waiting.delete(dispatchKey);
    notify(dispatchKey);
  }

  function markCountdown(dispatchKey: string, remainingMs: number, reason?: unknown): void {
    if (!dispatchKey || started.has(dispatchKey) || cancelled.has(dispatchKey)) return;
    deadlines.set(dispatchKey, now() + Math.max(0, remainingMs));
    if (typeof reason === 'string' && reason.trim()) waiting.set(dispatchKey, reason.trim());
    else waiting.delete(dispatchKey);
    notify(dispatchKey);
  }

  /** Load a chat's settings and cards. Concurrent calls share one request. */
  function load(sessionId: string): Promise<void> {
    const running = loads.get(sessionId);
    if (running) return running;
    const touched = new Set<string>();
    touchedDuringLoad.set(sessionId, touched);
    const run = (async () => {
      const snapshot = await api.getOrchestrateLaunch(sessionId);
      // Settings are ordered by revision; started and cancelled only ever
      // accumulate, so applying them late is always safe.
      applySettings(sessionId, snapshot.settings);
      const modes = epicModesFrom(snapshot.epicWorkerModes);
      if (modes) epicModes.set(sessionId, modes);
      else epicModes.delete(sessionId);
      const target = epicRunTargetFrom(snapshot.epicRunTarget);
      if (target) epicTargets.set(sessionId, target);
      else epicTargets.delete(sessionId);
      notify(epicKey(sessionId));
      for (const { dispatchKey, ...record } of snapshot.launched ?? []) {
        markStarted(dispatchKey, record);
      }
      for (const dispatchKey of snapshot.cancelled ?? []) markCancelled(dispatchKey);
      for (const dispatchKey of snapshot.dismissed ?? []) markCancelled(dispatchKey, true);
      // Countdowns can go either way, so the snapshot settles only the ones no
      // event has touched since the request went out.
      const pending = (snapshot.pending ?? []).filter((p) => !touched.has(p.dispatchKey));
      dropCountdowns(sessionId, new Set([...pending.map((p) => p.dispatchKey), ...touched]));
      for (const { dispatchKey, remainingMs, waiting: reason } of pending) {
        markCountdown(dispatchKey, remainingMs, reason);
      }
    })().finally(() => {
      loads.delete(sessionId);
      if (touchedDuringLoad.get(sessionId) === touched) touchedDuringLoad.delete(sessionId);
    });
    loads.set(sessionId, run);
    return run;
  }

  /**
   * Load a chat again after something changed on the server. A load already
   * in flight may have been answered before the change, so a fresh one
   * follows it instead of sharing it.
   */
  function reload(sessionId: string): Promise<void> {
    return (loads.get(sessionId) ?? Promise.resolve()).catch(() => {}).then(() => load(sessionId));
  }

  /**
   * Reload every chat this client holds launch state for. Call when the
   * WebSocket (re)connects: events sent while it was down are gone, so a card
   * could otherwise wait on a start, cancel or settings change it missed. A
   * load already in flight was asked before the reconnect, so a fresh one
   * follows it.
   */
  function refreshAll(): Promise<void> {
    const chats = new Set<string>([
      ...settings.keys(),
      ...orchestrating,
      ...loads.keys(),
      ...requested,
    ]);
    for (const key of deadlines.keys()) {
      const chat = parseSessionForwardDispatchKey(key)?.sessionId;
      if (chat) chats.add(chat);
    }
    return Promise.all(
      [...chats].map((chat) =>
        reload(chat).catch(() => {
          /* the panel offers a retry; the next reconnect tries again */
        }),
      ),
    ).then(() => {});
  }

  return {
    load,
    reload,
    refreshAll,

    /** Save Default build or Auto start. Rejects when the server did not take it. */
    async save(
      sessionId: string,
      patch: { mode?: SessionForwardMode; autoStart?: boolean },
    ): Promise<void> {
      const response = await api.putOrchestrateLaunch(sessionId, patch);
      applySettings(sessionId, response?.settings);
    },

    /**
     * Load a chat's launch state once, for a forward card in any chat (not
     * only Orchestrate), so a card dismissed on another device stays closed.
     * Reconnects refresh it through refreshAll.
     */
    ensureLoaded(sessionId: string | null | undefined): void {
      if (!sessionId || ensured.has(sessionId)) return;
      ensured.add(sessionId);
      requested.add(sessionId);
      void load(sessionId).catch(() => {
        ensured.delete(sessionId);
      });
    },

    /**
     * Stop the server countdown for a card; with `dismissed` also close it on
     * every device. Rejects when the server did not take it.
     */
    async cancel(
      sessionId: string,
      card: ForwardCardRef,
      opts: { dismissed?: boolean } = {},
    ): Promise<void> {
      const ref: ForwardCardRef = {
        messageId: card.messageId,
        forwardId: card.forwardId,
        occurrence: card.occurrence,
      };
      await api.cancelOrchestrateAutoStart(
        sessionId,
        opts.dismissed ? { ...ref, dismissed: true } : ref,
      );
      const key = sessionForwardDispatchKey({ sessionId, ...ref });
      if (key) markCancelled(key, !!opts.dismissed);
    },

    /** Feed any WebSocket event; the four launch events are picked out here. */
    handleEvent(data: unknown): void {
      const event = data as Record<string, unknown> | null;
      if (!event || typeof event.type !== 'string') return;
      const key = typeof event.dispatchKey === 'string' ? event.dispatchKey : '';
      const chat =
        parseSessionForwardDispatchKey(key)?.sessionId ??
        (typeof event.sessionId === 'string' ? event.sessionId : null);
      switch (event.type) {
        case ORCHESTRATE_LAUNCH_UPDATED_EVENT:
          if (chat) applySettings(chat, event.settings);
          return;
        case ORCHESTRATE_AUTO_START_SCHEDULED_EVENT:
          if (typeof event.remainingMs === 'number') {
            markCountdown(key, event.remainingMs, event.waiting);
          }
          break;
        case SESSION_FORWARD_STARTED_EVENT: {
          const s = event.started as Partial<ServerStartedForward> | undefined;
          if (s?.sessionId) {
            markStarted(key, {
              sessionId: String(s.sessionId),
              agentId: String(s.agentId ?? ''),
              name: String(s.name ?? ''),
              mode: String(s.mode ?? 'manual'),
            });
          }
          break;
        }
        case ORCHESTRATE_AUTO_START_CANCELLED_EVENT:
          markCancelled(key, event.dismissed === true);
          break;
        case ORCHESTRATE_AUTO_START_ENDED_EVENT:
          dropCountdown(key);
          break;
        default:
          return;
      }
      noteTouched(chat, key);
    },

    /** The chat's server settings, or null until they have loaded. */
    useSettings(sessionId: string | null | undefined): OrchestrateLaunchSettingsView | null {
      const key = sessionId ? settingsKey(sessionId) : null;
      return useSyncExternalStore(
        (listener) => subscribe(key, listener),
        () => (sessionId ? (settings.get(sessionId) ?? null) : null),
        () => null,
      );
    },
    getSettings: (sessionId: string): OrchestrateLaunchSettingsView | null =>
      settings.get(sessionId) ?? null,

    /** Whether the chat manages an epic, whose workers ignore Default build. */
    useManagesEpic(sessionId: string | null | undefined): boolean {
      const key = sessionId ? epicKey(sessionId) : null;
      return useSyncExternalStore(
        (listener) => subscribe(key, listener),
        () => Boolean(sessionId && epicModes.has(sessionId)),
        () => false,
      );
    },

    /**
     * The level the chat's epic starts this card's worker at, or null when the
     * chat manages no epic or the card is not on it.
     */
    useEpicWorkerMode(
      sessionId: string | null | undefined,
      cardId: string | null | undefined,
    ): SessionForwardMode | null {
      const key = sessionId ? epicKey(sessionId) : null;
      return useSyncExternalStore(
        (listener) => subscribe(key, listener),
        () => epicModeFor(sessionId, cardId),
        () => null,
      );
    },
    getEpicWorkerMode: epicModeFor,

    /** Where the chat's epic runs its workers, or null when unknown or no epic. */
    useEpicRunTarget(sessionId: string | null | undefined): EpicWorkerRunTarget | null {
      const key = sessionId ? epicKey(sessionId) : null;
      return useSyncExternalStore(
        (listener) => subscribe(key, listener),
        () => (sessionId ? (epicTargets.get(sessionId) ?? null) : null),
        () => null,
      );
    },

    /**
     * A forward card for a kanban card the chat's epic levels do not list yet
     * (added after the last load): reload once so it shows the epic's level.
     */
    refreshEpicCard(sessionId: string | null | undefined, cardId: string | null | undefined): void {
      if (!sessionId || !cardId) return;
      const modes = epicModes.get(sessionId);
      if (!modes || modes.has(cardId)) return;
      const asked = `${sessionId}:${cardId}`;
      if (epicCardsRequested.has(asked)) return;
      epicCardsRequested.add(asked);
      void load(sessionId).catch(() => {});
    },

    /** When the server will start this card (this device's clock), or null. */
    useDeadline(dispatchKey: string | null): number | null {
      return useSyncExternalStore(
        (listener) => subscribe(dispatchKey, listener),
        () => (dispatchKey ? (deadlines.get(dispatchKey) ?? null) : null),
        () => null,
      );
    },
    getDeadline: (dispatchKey: string): number | null => deadlines.get(dispatchKey) ?? null,

    /**
     * Why the server is holding this card (for example, the epic has no free
     * worker slot), or null when it is counting down to a start.
     */
    useWaiting(dispatchKey: string | null): string | null {
      return useSyncExternalStore(
        (listener) => subscribe(dispatchKey, listener),
        () => (dispatchKey ? (waiting.get(dispatchKey) ?? null) : null),
        () => null,
      );
    },
    getWaiting: (dispatchKey: string): string | null => waiting.get(dispatchKey) ?? null,

    useCancelled(dispatchKey: string | null): boolean {
      return useSyncExternalStore(
        (listener) => subscribe(dispatchKey, listener),
        () => Boolean(dispatchKey && cancelled.has(dispatchKey)),
        () => false,
      );
    },

    /** True once the person dismissed this card on any device. */
    useDismissed(dispatchKey: string | null): boolean {
      return useSyncExternalStore(
        (listener) => subscribe(dispatchKey, listener),
        () => Boolean(dispatchKey && dismissed.has(dispatchKey)),
        () => false,
      );
    },
    isDismissed: (dispatchKey: string | null): boolean =>
      Boolean(dispatchKey && dismissed.has(dispatchKey)),

    /** The session the server started for this card, or null. */
    useStarted(dispatchKey: string | null): ServerStartedForward | null {
      return useSyncExternalStore(
        (listener) => subscribe(dispatchKey, listener),
        () => (dispatchKey ? (started.get(dispatchKey) ?? null) : null),
        () => null,
      );
    },

    /** Publish whether a chat is in Orchestrate mode right now. */
    setSessionActive(sessionId: string, active: boolean): void {
      if (orchestrating.has(sessionId) === active) return;
      if (active) orchestrating.add(sessionId);
      else orchestrating.delete(sessionId);
      notify(`active:${sessionId}`);
    },
    useSessionActive(sessionId: string | null | undefined): boolean {
      const key = sessionId ? `active:${sessionId}` : null;
      return useSyncExternalStore(
        (listener) => subscribe(key, listener),
        () => Boolean(sessionId && orchestrating.has(sessionId)),
        () => false,
      );
    },

    resetForTests(): void {
      orchestrating.clear();
      settings.clear();
      epicModes.clear();
      epicTargets.clear();
      epicCardsRequested.clear();
      started.clear();
      cancelled.clear();
      dismissed.clear();
      ensured.clear();
      requested.clear();
      deadlines.clear();
      waiting.clear();
      loads.clear();
      touchedDuringLoad.clear();
      listeners.clear();
    },
  };
}

export type OrchestrateLaunchClient = ReturnType<typeof createOrchestrateLaunchClient>;

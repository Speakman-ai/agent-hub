/**
 * Starts, replays and tracks product tours. A module-level store rather than
 * a React provider, so any surface (the main shell, Code mode) can start a
 * tour or check whether one is running without sharing a component tree.
 */
import { useEffect, useRef, useSyncExternalStore } from 'react';
import { api } from '../utils/api';
import { holdCodeViewWorkbench } from '../components/codeview/codeViewModel';
import { getGatewayHubScope, onGatewayProjectHintChange } from '../utils/gatewayProject';
import { resolveTourSteps, runDriverTour, type TourRunHandle } from './driverTour';
import { nextTourState, partsToAutoStart, stepsForParts } from './tourState';
import { tourAutoStartSuppressed } from './suppress';
import { getTour } from './tours';
import type { StoredTourState, TourContext, TourOutcome } from './types';

interface Running {
  tourId: string;
  handle: TourRunHandle | null;
}

let running: Running | null = null;
/**
 * Progress per Hub scope (`getGatewayHubScope`): in the desktop app, `/me/tours`
 * goes to the Hub of the shown project, so local and each Hub have their own
 * user and their own rows.
 */
interface ScopeCache {
  states: Map<string, StoredTourState> | null;
  loading: Promise<Map<string, StoredTourState> | null> | null;
  /** Outcomes recorded in this page, so a load that races the PUT cannot undo them. */
  localWrites: Map<string, StoredTourState>;
}
const caches = new Map<string, ScopeCache>();

function cacheFor(scope: string): ScopeCache {
  let c = caches.get(scope);
  if (!c) {
    c = { states: null, loading: null, localWrites: new Map() };
    caches.set(scope, c);
  }
  return c;
}

function useHubScope(): string {
  return useSyncExternalStore(onGatewayProjectHintChange, getGatewayHubScope, () => 'local');
}
const listeners = new Set<() => void>();

function emit() {
  for (const l of listeners) l();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function isTourRunning(): boolean {
  return running !== null;
}

export function getRunningTourId(): string | null {
  return running?.tourId ?? null;
}

/** The id of the tour on screen, or null. Re-renders when it changes. */
export function useRunningTourId(): string | null {
  return useSyncExternalStore(subscribe, getRunningTourId, () => null);
}

function isDesktopApp(): boolean {
  return typeof window !== 'undefined' && !!window.electronAPI;
}

/**
 * The caller's stored tour states on the shown Hub scope, loaded once per
 * scope. Null when the server could not say, or the scope changed while
 * loading (the answer may be another Hub's).
 */
export function loadTourStates(): Promise<Map<string, StoredTourState> | null> {
  const scope = getGatewayHubScope();
  const c = cacheFor(scope);
  if (c.states) return Promise.resolve(c.states);
  if (!c.loading) {
    c.loading = api
      .getMyTours()
      .then((res) => {
        if (getGatewayHubScope() !== scope) return null;
        const loaded = new Map<string, StoredTourState>(res.tours.map((t) => [t.tourId, t]));
        for (const [id, st] of c.localWrites) loaded.set(id, st);
        c.states = loaded;
        return loaded;
      })
      .catch(() => null)
      .finally(() => {
        c.loading = null;
      });
  }
  return c.loading;
}

async function record(scope: string, tourId: string, ranParts: string[], outcome: TourOutcome) {
  const def = getTour(tourId);
  if (!def) return;
  const c = cacheFor(scope);
  const previous = c.localWrites.get(tourId) ?? c.states?.get(tourId);
  const next = nextTourState(def, previous, ranParts, outcome);
  if (!next) return;
  c.localWrites.set(tourId, next);
  if (c.states) c.states.set(tourId, next);
  // The request follows the shown project's Hub. When that moved to another
  // Hub during the run, the outcome belongs to the scope the run started on:
  // keep it in this page and do not write it to the wrong Hub.
  if (getGatewayHubScope() !== scope) return;
  try {
    await api.putMyTour(tourId, {
      status: next.status,
      version: next.version,
      completedParts: next.completedParts,
    });
  } catch {
    // Not stored: the tour may show again next time, which is harmless.
  }
}

export interface StartTourOptions {
  /** Parts to run. Default: every part (a replay). */
  parts?: string[];
}

/**
 * Start `tourId` now. Returns false when it is unknown, another tour is
 * running, or none of its steps can show.
 */
export function startTour(tourId: string, opts: StartTourOptions = {}): boolean {
  if (running) return false;
  const def = getTour(tourId);
  if (!def) return false;
  const parts = opts.parts ?? def.parts.map((p) => p.id);
  const steps = resolveTourSteps(stepsForParts(def, parts));
  if (!steps.length) return false;
  const scope = getGatewayHubScope();
  const current: Running = { tourId, handle: null };
  running = current;
  emit();
  // The scrim covers the whole window, so the desktop Code view's native
  // editor must hide for the run (a replay can start with it on screen).
  const releaseWorkbench = holdCodeViewWorkbench();
  current.handle = runDriverTour({
    steps,
    desktop: isDesktopApp(),
    onEnd: (outcome) => {
      releaseWorkbench();
      if (running === current) {
        running = null;
        emit();
      }
      void record(scope, tourId, parts, outcome);
    },
  });
  return true;
}

/** Replay: the whole tour, whatever was stored. Stops a running tour first. */
export function replayTour(tourId: string): boolean {
  stopTour();
  return startTour(tourId);
}

export function stopTour() {
  running?.handle?.stop();
  running = null;
  emit();
}

/**
 * Auto-start `tourId` once for a user who has not finished or dismissed it,
 * when `enabled` and the parts it still owes are allowed by `context`.
 */
export function useTourAutoStart(
  tourId: string,
  { enabled, context }: { enabled: boolean; context: TourContext },
) {
  const runningId = useRunningTourId();
  const scope = useHubScope();
  const key = JSON.stringify(context);
  useEffect(() => {
    if (!enabled || runningId || tourAutoStartSuppressed()) return undefined;
    const def = getTour(tourId);
    if (!def) return undefined;
    let cancelled = false;
    void loadTourStates().then((loaded) => {
      if (cancelled || !loaded || isTourRunning() || getGatewayHubScope() !== scope) return;
      const parts = partsToAutoStart(def, loaded.get(tourId), JSON.parse(key) as TourContext);
      if (parts.length) startTour(tourId, { parts });
    });
    return () => {
      cancelled = true;
    };
  }, [tourId, enabled, runningId, key, scope]);
}

/** Replay requests from outside React: the desktop Help > Replay Tour item. */
export const REPLAY_TOUR_EVENT = 'agenthub:replay-tour';
/**
 * Set on `window` while the listener is mounted. The desktop app polls it so a
 * replay sent to a window that is still opening waits for the app to listen.
 */
export const REPLAY_TOUR_READY_FLAG = '__agentHubReplayTourReady';

/**
 * Listen for replay requests. One that names no tour (the desktop Help menu)
 * replays `surfaceTour()`, the tour of the surface on screen.
 */
export function useReplayTourEvent(surfaceTour: () => string = () => 'main') {
  const surfaceRef = useRef(surfaceTour);
  surfaceRef.current = surfaceTour;
  useEffect(() => {
    const flags = window as unknown as Record<string, unknown>;
    const onReplay = (e: Event) => {
      const id = (e as CustomEvent<{ tourId?: unknown } | null>).detail?.tourId;
      replayTour(typeof id === 'string' && id ? id : surfaceRef.current());
    };
    window.addEventListener(REPLAY_TOUR_EVENT, onReplay);
    flags[REPLAY_TOUR_READY_FLAG] = true;
    return () => {
      window.removeEventListener(REPLAY_TOUR_EVENT, onReplay);
      delete flags[REPLAY_TOUR_READY_FLAG];
    };
  }, []);
}

export function resetTourControllerForTests() {
  running?.handle?.stop();
  running = null;
  caches.clear();
  listeners.clear();
}

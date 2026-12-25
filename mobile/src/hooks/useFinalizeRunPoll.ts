/**
 * Mobile mirror of the web `useFinalizeRun` hook.
 *
 * Polls `GET /sessions/:id/finalize-runs/latest`, fast while a run is in
 * flight and slow otherwise, and exposes the `{ run, steps, phases, status,
 * phase, qaProgress }` shape the finalize components read. QA progress also
 * arrives live as `finalize_qa_progress` events.
 *
 * Polling stops while the app is in the background and starts over with a read
 * when it returns or the WebSocket reconnects, so neither a request that hung
 * while suspended nor a missed event leaves an old state on screen.
 */
import { useState, useEffect, useCallback, useRef } from 'react';
import type { FinalizeQaProgress } from '@shared/utils/finalizeQaProgress';
import { useApp } from '../context/AppContext';
import { api } from '../utils/api';
import { finalizeQaEvents } from '../utils/finalizeQaEvents';
import { isFinalizeBlocked, judgeFinalizeQaEvent } from '../utils/finalizeRun';
import {
  emptyFinalizeRunState,
  normalizeFinalizeRunResult,
  isFreshGeneration,
} from '../utils/finalizeView';
import { useAppActive } from './useAppActive';
const ACTIVE_INTERVAL_MS = 2000;
const IDLE_INTERVAL_MS = 8000;
export function useFinalizeRunPoll(sessionId: any, { enabled = true }: any = {}) {
  const { connected } = useApp();
  const appActive = useAppActive();
  const [run, setRun] = useState<any>(null);
  const [steps, setSteps] = useState<any[]>([]);
  const [phases, setPhases] = useState<any>(null);
  const [qaProgress, setQaProgress] = useState<FinalizeQaProgress | null>(null);
  const [loading, setLoading] = useState(true);
  // What is on screen, for requests and events that resolve between renders.
  const shownRef = useRef<{ run: any; qaProgress: FinalizeQaProgress | null }>({
    run: null,
    qaProgress: null,
  });
  // Monotonic generation token, bumped every time polling (re)starts. An
  // in-flight request captures it live; if the session changes before the
  // request resolves, the token no longer matches and the response is dropped.
  // A shared boolean ref can't do this: the next effect would reset it to
  // false, letting session A's late response install under session B.
  const genRef = useRef(0);
  // Orders requests, so a slow one never puts back an older answer.
  const sentRef = useRef(0);
  const appliedRef = useRef(0);
  // Counts live QA events, so a request that was already out when one arrived
  // does not put older progress back.
  const qaEventsRef = useRef(0);
  const show = useCallback((next: ReturnType<typeof normalizeFinalizeRunResult>) => {
    shownRef.current = { run: next.run, qaProgress: next.qaProgress };
    setRun(next.run);
    setSteps(next.steps);
    setPhases(next.phases);
    setQaProgress(next.qaProgress);
  }, []);
  const fetchOnce = useCallback(async () => {
    if (!sessionId) return null;
    const myGen = genRef.current;
    const order = ++sentRef.current;
    const qaEventsBefore = qaEventsRef.current;
    try {
      const data = await api.getLatestFinalizeRunForSession(sessionId);
      if (!isFreshGeneration(myGen, genRef.current)) return null;
      if (order < appliedRef.current) return shownRef.current.run;
      appliedRef.current = order;
      const next = normalizeFinalizeRunResult(data);
      const shown = shownRef.current.qaProgress;
      const sameRun = !!shown && shown.runId === next.run?.id;
      if (qaEventsRef.current !== qaEventsBefore && sameRun) next.qaProgress = shown;
      show(next);
      return next.run;
    } catch {
      // Transient fetch failures shouldn't blank the UI — keep the last run,
      // but only if this request still belongs to the current session.
      return isFreshGeneration(myGen, genRef.current) ? shownRef.current.run : null;
    } finally {
      if (isFreshGeneration(myGen, genRef.current)) setLoading(false);
    }
  }, [sessionId, show]);
  useEffect(() => {
    // A new session must not inherit the previous session's run. Clear the
    // finalize state up front so FinalizeBar can't render a stale run
    // id/status — and let Stop/Push act on the wrong run — before the first
    // poll for this session resolves.
    show(emptyFinalizeRunState());
    setLoading(!!sessionId && enabled);
  }, [sessionId, enabled, show]);
  useEffect(() => {
    if (!sessionId || !enabled || !appActive) return undefined;
    // Drops requests sent before this (re)start: they may belong to another
    // session, or have hung while the app was suspended.
    genRef.current += 1;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      const latest = await fetchOnce();
      if (!active) return;
      timer = setTimeout(
        tick,
        isFinalizeBlocked(latest?.status) ? ACTIVE_INTERVAL_MS : IDLE_INTERVAL_MS,
      );
    };
    void tick();
    return () => {
      active = false;
      // Invalidate this generation so a late in-flight response is dropped even
      // before the next effect runs.
      genRef.current += 1;
      clearTimeout(timer);
    };
  }, [sessionId, enabled, appActive, connected, fetchOnce]);
  useEffect(() => {
    if (!sessionId || !enabled) return undefined;
    return finalizeQaEvents.subscribe((event) => {
      const shown = shownRef.current;
      const verdict = judgeFinalizeQaEvent(event, {
        sessionId,
        runId: shown.run?.id ?? null,
        progress: shown.qaProgress,
      });
      if (verdict === 'refetch') void fetchOnce();
      if (verdict !== 'apply') return;
      qaEventsRef.current += 1;
      shownRef.current = { ...shown, qaProgress: event.progress };
      setQaProgress(event.progress);
    });
  }, [sessionId, enabled, fetchOnce]);
  return {
    run,
    steps,
    phases,
    qaProgress,
    status: run?.status ?? null,
    phase: run?.phase ?? null,
    loading,
    refetch: fetchOnce,
  };
}

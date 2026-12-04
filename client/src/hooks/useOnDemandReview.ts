import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../utils/api';
import { isOnDemandReviewEvent, type OnDemandReviewSummary } from '@shared/utils/onDemandReview';

/** App.tsx re-dispatches the `on_demand_review` WebSocket event under this name. */
export const ON_DEMAND_REVIEW_WINDOW_EVENT = 'agenthub:on-demand-review';

const POLL_MS = 2000;

/**
 * The session's latest on-demand review: read on mount, followed through the
 * WebSocket event, and polled while one runs. `start` and `cancel` throw the
 * Hub's message when it refuses.
 */
export function useOnDemandReview(sessionId: string | null | undefined, enabled: boolean) {
  const [review, setReview] = useState<OnDemandReviewSummary | null>(null);
  const [starting, setStarting] = useState(false);
  const current = useRef(sessionId);
  current.current = sessionId;
  // Bumped whenever newer state arrives (start, cancel, an event, another
  // session). A read that started before then answers with older state and is
  // dropped, so it cannot clear a review that is running.
  const generation = useRef(0);
  const apply = useCallback((next: OnDemandReviewSummary | null) => {
    generation.current++;
    setReview(next);
  }, []);

  const refresh = useCallback(async () => {
    const id = current.current;
    if (!id) return;
    const asked = generation.current;
    try {
      const res = await api.getOnDemandReview(id);
      if (current.current === id && generation.current === asked) apply(res.review ?? null);
    } catch {
      // Keep the last state; the next poll or event retries.
    }
  }, [apply]);

  useEffect(() => {
    apply(null);
    if (!enabled || !sessionId) return undefined;
    void refresh();
    const onEvent = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      if (isOnDemandReviewEvent(detail) && detail.sessionId === current.current) {
        apply(detail.review);
      }
    };
    window.addEventListener(ON_DEMAND_REVIEW_WINDOW_EVENT, onEvent);
    return () => window.removeEventListener(ON_DEMAND_REVIEW_WINDOW_EVENT, onEvent);
  }, [sessionId, enabled, refresh, apply]);

  const running = review?.status === 'running';
  useEffect(() => {
    if (!enabled || !running) return undefined;
    const timer = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(timer);
  }, [enabled, running, refresh]);

  const start = useCallback(async () => {
    if (!sessionId) return;
    setStarting(true);
    try {
      const res = await api.startOnDemandReview(sessionId);
      if (current.current === sessionId) apply(res.review);
    } finally {
      setStarting(false);
    }
  }, [sessionId, apply]);

  const cancel = useCallback(async () => {
    if (!sessionId) return;
    const res = await api.cancelOnDemandReview(sessionId);
    if (current.current === sessionId) apply(res.review);
    void refresh();
  }, [sessionId, refresh, apply]);

  return { review, running, starting, start, cancel, refresh };
}

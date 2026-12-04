/**
 * On-demand review on mobile: the result note in the chat, and the Review
 * action for the owner's desktop-run session while its machine is online.
 * Ask agent to fix is not offered here: mobile cannot put text in another
 * device's composer, and the session's turns run on that machine.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import {
  findingLocation,
  formatElapsed,
  onDemandResultSummary,
  onDemandReviewAvailability,
  parseOnDemandReviewMetadata,
  type OnDemandReviewSession,
  type OnDemandReviewSummary,
} from '@shared/utils/onDemandReview';
import { api } from '../utils/api';
import { colors } from '../theme/colors';

const POLL_MS = 2000;

export function OnDemandReviewBlock({ message }: { message: { metadata?: unknown } }) {
  const review = useMemo(() => parseOnDemandReviewMetadata(message.metadata), [message.metadata]);
  if (!review) return null;
  const notes = [
    review.status === 'failed' || review.status === 'cancelled' || review.status === 'no_changes'
      ? review.message
      : null,
    review.partial
      ? 'Part of the diff was too large to include; the reviewer covered what fit.'
      : null,
    review.changesInProgress
      ? 'The agent was working while this ran, so some changes may have been mid-edit.'
      : null,
    review.baseNote,
  ].filter((n): n is string => !!n);
  return (
    <View style={styles.container} testID="on-demand-review-block">
      <View style={styles.card}>
        <Text style={styles.title}>
          On-demand review: {onDemandResultSummary(review)}
          {review.baseBranch ? ` against ${review.baseBranch}` : ''}
        </Text>
        {notes.map((n) => (
          <Text key={n} style={styles.note}>
            {n}
          </Text>
        ))}
        {review.findings.map((f) => (
          <View key={f.id} style={styles.finding} testID="on-demand-review-finding">
            <Text style={styles.location}>
              {findingLocation(f)}
              {f.severity != null ? ` · ${f.severity}/10` : ''}
            </Text>
            <Text style={styles.body} selectable>
              {f.body}
            </Text>
          </View>
        ))}
      </View>
    </View>
  );
}

/** Review, then Reviewing with elapsed time and Cancel, then the result. */
export function OnDemandReviewAction({
  session,
  currentUserId,
  now = Date.now,
}: {
  session: (OnDemandReviewSession & { id?: string | null }) | null | undefined;
  currentUserId: string | null;
  now?: () => number;
}) {
  const { show } = onDemandReviewAvailability(session, { surface: 'mobile', currentUserId });
  const sessionId = session?.id ?? null;
  const [review, setReview] = useState<OnDemandReviewSummary | null>(null);
  const [tick, setTick] = useState(() => now());
  // The session shown now, and a counter bumped whenever newer state arrives.
  // An answer for another session, or a read that started before a start or
  // cancel answered, is dropped so it cannot clear a running review.
  const currentSession = useRef(sessionId);
  currentSession.current = sessionId;
  const generation = useRef(0);
  const apply = useCallback((forSession: string, next: OnDemandReviewSummary | null) => {
    if (currentSession.current !== forSession) return;
    generation.current++;
    setReview(next);
  }, []);
  const refresh = useCallback(async () => {
    if (!sessionId) return;
    const asked = generation.current;
    try {
      const res = await api.getOnDemandReview(sessionId);
      if (generation.current === asked) apply(sessionId, res.review ?? null);
    } catch {
      // The next poll retries.
    }
  }, [sessionId, apply]);
  useEffect(() => {
    generation.current++;
    setReview(null);
    if (show) void refresh();
  }, [show, refresh]);
  const running = review?.status === 'running';
  useEffect(() => {
    if (!show || !running) return undefined;
    const timer = setInterval(() => {
      setTick(now());
      void refresh();
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [show, running, refresh, now]);

  if (!show || !sessionId) return null;
  const fail = (err: unknown) =>
    Alert.alert('Review', err instanceof Error ? err.message : String(err));
  if (running && review) {
    return (
      <View style={styles.row} testID="on-demand-review-action">
        <Text style={styles.progress}>Reviewing {formatElapsed(tick - review.startedAt)}</Text>
        <TouchableOpacity
          testID="on-demand-review-cancel"
          accessibilityRole="button"
          onPress={() =>
            api.cancelOnDemandReview(sessionId).then((r) => apply(sessionId, r.review), fail)
          }
          style={styles.button}
        >
          <Text style={styles.buttonText}>Cancel</Text>
        </TouchableOpacity>
      </View>
    );
  }
  return (
    <View style={styles.row} testID="on-demand-review-action">
      <TouchableOpacity
        testID="on-demand-review-start"
        accessibilityRole="button"
        accessibilityLabel="Review the current changes"
        onPress={() =>
          api.startOnDemandReview(sessionId).then((r) => {
            setTick(now());
            apply(sessionId, r.review);
          }, fail)
        }
        style={styles.button}
      >
        <Text style={styles.buttonText}>Review</Text>
      </TouchableOpacity>
      {review && review.status !== 'running' ? (
        <Text style={styles.result} numberOfLines={1} testID="on-demand-review-result">
          {onDemandResultSummary(review)}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { alignItems: 'center', marginBottom: 12, paddingHorizontal: 12 },
  card: {
    width: '95%',
    borderWidth: 1,
    borderColor: colors.gray800,
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 10,
    backgroundColor: colors.gray900,
  },
  title: { color: colors.gray200, fontSize: 13, fontWeight: '600' },
  note: { color: colors.gray400, fontSize: 12, marginTop: 4 },
  finding: { marginTop: 8, borderTopWidth: 1, borderTopColor: colors.gray800, paddingTop: 6 },
  location: { color: colors.gray400, fontSize: 11, fontFamily: 'Courier' },
  body: { color: colors.gray300, fontSize: 12, marginTop: 2 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 16, paddingTop: 4 },
  button: {
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 3,
    backgroundColor: colors.gray800,
  },
  buttonText: { color: colors.gray300, fontSize: 12 },
  progress: { color: colors.sky300, fontSize: 12 },
  result: { color: colors.gray400, fontSize: 12, flexShrink: 1 },
});

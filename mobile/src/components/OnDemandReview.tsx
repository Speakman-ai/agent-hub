/**
 * On-demand review on mobile: the result note in the chat, and the Review
 * action for the owner's desktop-run session while its machine is online.
 * Ask agent to fix sends the finding as a message, like web, and Fix all sends
 * every finding in one message; ChatScreen passes
 * `onAskAgent` only when this device may send to the session. The sender
 * returns false (or rejects) when the message did not leave the device.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import {
  askToFixAllOnDemandPrompt,
  askToFixOnDemandPrompt,
  findingLocation,
  formatElapsed,
  onDemandBaseLabel,
  onDemandEngineChoices,
  onDemandResultSummary,
  onDemandReviewAvailability,
  onDemandReviewLabel,
  onDemandReviewNotes,
  onDemandReviewRan,
  parseOnDemandReviewMetadata,
  type OnDemandFinding,
  type OnDemandReviewSession,
  type OnDemandReviewSummary,
} from '@shared/utils/onDemandReview';
import { engineLabel } from '@shared/utils/engineStartFailure';
import { api } from '../utils/api';
import { colors } from '../theme/colors';
import { OnDemandReviewBranchPicker } from './OnDemandReviewBranchPicker';

/**
 * The Ask agent to fix sender for this screen, or undefined to hide the
 * button: it sends like a typed message, so it is offered only where the
 * composer can send (the shared desktop-run composer helper has no block and
 * the composer is not locked). An offline machine still gets it; the message
 * queues like a typed one.
 */
export function onDemandAskAgent(
  composerBlock: string | null,
  composerLocked: boolean,
  send: (text: string) => unknown,
): ((text: string) => unknown) | undefined {
  return composerBlock || composerLocked ? undefined : send;
}

const POLL_MS = 2000;

/**
 * Review with another engine, for a review whose engine could not start on
 * the machine. The person picks each time or keeps the pick for the machine.
 */
export function OtherEngineChoice({
  sessionId,
  choices,
  machine,
  onPick,
  idPrefix = 'on-demand-review',
  emptyText,
  canRemember = true,
}: {
  sessionId: string;
  choices: string[];
  machine: string | null;
  /** Run with the picked engine; defaults to starting an on-demand review. */
  onPick?: (engine: string, remember: boolean) => Promise<unknown>;
  /** Prefix of the test ids, so each place that shows the picker is addressable. */
  idPrefix?: string;
  /** What to say when no engine can start there. */
  emptyText?: string;
  /** Offer to keep the pick as the machine's reviewer engine (only when the review runs there). */
  canRemember?: boolean;
}) {
  const [remember, setRemember] = useState(false);
  const [busy, setBusy] = useState(false);
  if (!choices.length) {
    return (
      <Text style={styles.note} testID={`${idPrefix}-no-engines`}>
        {emptyText ?? `No other engine can start on ${machine ?? 'that computer'} either.`}
      </Text>
    );
  }
  const run = async (engine: string) => {
    setBusy(true);
    try {
      if (onPick) await onPick(engine, remember);
      else await api.startOnDemandReview(sessionId, { engine, rememberEngine: remember });
    } catch (err) {
      Alert.alert('Review', (err as Error)?.message || 'Could not start the review.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <View testID={`${idPrefix}-other-engine`}>
      <Text style={styles.note}>Review with another engine:</Text>
      <View style={styles.engineRow}>
        {choices.map((engine) => (
          <TouchableOpacity
            key={engine}
            testID={`${idPrefix}-engine-${engine}`}
            accessibilityRole="button"
            accessibilityState={{ disabled: busy }}
            disabled={busy}
            onPress={() => void run(engine)}
            hitSlop={HIT_SLOP}
            style={styles.button}
          >
            <Text style={styles.buttonText}>{engineLabel(engine)}</Text>
          </TouchableOpacity>
        ))}
      </View>
      {machine && canRemember ? (
        <TouchableOpacity
          testID={`${idPrefix}-remember-engine`}
          accessibilityRole="checkbox"
          accessibilityState={{ checked: remember }}
          onPress={() => setRemember((v) => !v)}
          hitSlop={HIT_SLOP}
        >
          <Text style={styles.note}>
            {remember ? '[x]' : '[ ]'} Use it for every review on {machine}
          </Text>
        </TouchableOpacity>
      ) : null}
    </View>
  );
}
const HIT_SLOP = { top: 8, bottom: 8, left: 8, right: 8 };
/** Pending/sent key for Fix all; finding ids are reviewer row ids, never this. */
const FIX_ALL_KEY = '\u0000fix-all';

export function OnDemandReviewBlock({
  message,
  onAskAgent,
}: {
  message: { metadata?: unknown };
  onAskAgent?: (text: string) => unknown;
}) {
  const review = useMemo(() => parseOnDemandReviewMetadata(message.metadata), [message.metadata]);
  // Findings sending or sent; a ref as well as state so a double tap that
  // lands before the re-render still sends once.
  const busyRef = useRef(new Set<string>());
  const [sent, setSent] = useState<ReadonlySet<string>>(() => new Set());
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());
  if (!review) return null;
  const sendOnce = async (key: string, prompt: string, title: string) => {
    if (!onAskAgent || busyRef.current.has(key)) return;
    busyRef.current.add(key);
    setPending((prev) => new Set(prev).add(key));
    let ok = false;
    try {
      ok = (await onAskAgent(prompt)) !== false;
    } catch {
      ok = false;
    }
    setPending((prev) => {
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
    if (ok) {
      setSent((prev) => new Set(prev).add(key));
    } else {
      busyRef.current.delete(key);
      Alert.alert(title, 'The message was not sent. Check the connection and try again.');
    }
  };
  const askToFix = (f: OnDemandFinding) =>
    sendOnce(f.id, askToFixOnDemandPrompt(f), 'Ask agent to fix');
  const fixAll = () => sendOnce(FIX_ALL_KEY, askToFixAllOnDemandPrompt(review.findings), 'Fix all');
  const fixAllDone = sent.has(FIX_ALL_KEY) || pending.has(FIX_ALL_KEY);
  const notes = onDemandReviewNotes(review);
  const choices = onDemandEngineChoices(review);
  return (
    <View style={styles.container} testID="on-demand-review-block">
      <View style={styles.card}>
        <Text style={styles.title}>
          On-demand review: {onDemandResultSummary(review)}
          {onDemandReviewRan(review) && review.baseBranch ? ` ${onDemandBaseLabel(review)}` : ''}
        </Text>
        {notes.map((n) => (
          <Text key={n} style={styles.note}>
            {n}
          </Text>
        ))}
        {choices ? (
          <OtherEngineChoice
            sessionId={review.sessionId}
            choices={choices}
            machine={review.ranOn}
          />
        ) : null}
        {onAskAgent && review.findings.length > 1 ? (
          <TouchableOpacity
            testID="on-demand-review-fix-all"
            accessibilityRole="button"
            accessibilityLabel={`Fix all ${review.findings.length} findings`}
            accessibilityState={{ disabled: fixAllDone }}
            disabled={fixAllDone}
            onPress={() => void fixAll()}
            hitSlop={HIT_SLOP}
            style={[styles.button, styles.fixAll, fixAllDone && styles.buttonDone]}
          >
            <Text style={styles.buttonText}>
              {sent.has(FIX_ALL_KEY)
                ? 'Sent'
                : pending.has(FIX_ALL_KEY)
                  ? 'Sending'
                  : `Fix all (${review.findings.length})`}
            </Text>
          </TouchableOpacity>
        ) : null}
        {review.findings.map((f) => (
          <View key={f.id} style={styles.finding} testID="on-demand-review-finding">
            <View style={styles.findingHeader}>
              <Text style={styles.location} numberOfLines={1}>
                {findingLocation(f)}
                {f.severity != null ? ` · ${f.severity}/10` : ''}
              </Text>
              {onAskAgent ? (
                <TouchableOpacity
                  testID="on-demand-review-ask-fix"
                  accessibilityRole="button"
                  accessibilityLabel={`Ask agent to fix ${findingLocation(f)}`}
                  accessibilityState={{ disabled: sent.has(f.id) || pending.has(f.id) }}
                  disabled={sent.has(f.id) || pending.has(f.id)}
                  onPress={() => void askToFix(f)}
                  hitSlop={HIT_SLOP}
                  style={[
                    styles.button,
                    (sent.has(f.id) || pending.has(f.id)) && styles.buttonDone,
                  ]}
                >
                  <Text style={styles.buttonText}>
                    {sent.has(f.id) ? 'Sent' : pending.has(f.id) ? 'Sending' : 'Ask agent to fix'}
                  </Text>
                </TouchableOpacity>
              ) : null}
            </View>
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
  const [baseChoice, setBaseChoice] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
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
      if (generation.current === asked && currentSession.current === sessionId) {
        apply(sessionId, res.review ?? null);
        setBaseChoice(res.baseChoice ?? null);
      }
    } catch {
      // The next poll retries.
    }
  }, [sessionId, apply]);
  useEffect(() => {
    generation.current++;
    setReview(null);
    setBaseChoice(null);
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
  const start = (opts: { baseBranch?: string | null } = {}) => {
    setPicking(false);
    api.startOnDemandReview(sessionId, opts).then((r) => {
      // The screen may show another session by now; its state is not this answer's.
      if (currentSession.current !== sessionId) return;
      setTick(now());
      apply(sessionId, r.review);
      if (opts.baseBranch !== undefined) setBaseChoice(opts.baseBranch);
    }, fail);
  };
  if (running && review) {
    return (
      <View style={styles.row} testID="on-demand-review-action">
        <Text style={styles.progress}>
          Reviewing{review.baseBranch ? ` against ${review.baseBranch}` : ''}{' '}
          {formatElapsed(tick - review.startedAt)}
        </Text>
        {review.message ? (
          <Text style={styles.retryWait} numberOfLines={2} testID="on-demand-review-retry-wait">
            {review.message}
          </Text>
        ) : null}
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
        onPress={() => start()}
        style={styles.button}
      >
        <Text style={styles.buttonText} numberOfLines={1}>
          {onDemandReviewLabel(baseChoice)}
        </Text>
      </TouchableOpacity>
      <TouchableOpacity
        testID="on-demand-review-branch-toggle"
        accessibilityRole="button"
        accessibilityLabel="Choose the branch to review against"
        onPress={() => setPicking(true)}
        style={styles.button}
      >
        <Text style={styles.buttonText}>Branch</Text>
      </TouchableOpacity>
      {review && review.status !== 'running' ? (
        <Text style={styles.result} numberOfLines={1} testID="on-demand-review-result">
          {onDemandResultSummary(review)}
          {onDemandReviewRan(review) && review.baseBranch ? ` ${onDemandBaseLabel(review)}` : ''}
        </Text>
      ) : null}
      <OnDemandReviewBranchPicker
        sessionId={sessionId}
        visible={picking}
        baseChoice={baseChoice}
        onPick={(baseBranch) => start({ baseBranch })}
        onClose={() => setPicking(false)}
      />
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
  engineRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 4 },
  finding: { marginTop: 8, borderTopWidth: 1, borderTopColor: colors.gray800, paddingTop: 6 },
  findingHeader: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  location: { color: colors.gray400, fontSize: 11, fontFamily: 'Courier', flex: 1 },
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
  buttonDone: { opacity: 0.6 },
  fixAll: { alignSelf: 'flex-start', marginTop: 6 },
  buttonText: { color: colors.gray300, fontSize: 12 },
  progress: { color: colors.sky300, fontSize: 12 },
  retryWait: { color: colors.amber400, fontSize: 12, flexShrink: 1 },
  result: { color: colors.gray400, fontSize: 12, flexShrink: 1 },
});

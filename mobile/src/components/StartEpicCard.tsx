import React, { useCallback, useEffect, useRef, useState } from 'react';
import { View, Text, TouchableOpacity, StyleSheet, ActivityIndicator } from 'react-native';
import { api } from '../utils/api';
import { useApp } from '../context/AppContext';
import { colors } from '../theme/colors';
import { epicPlanningOn, keepPlanningAnswerText } from '@shared/utils/epicPlanning';
import type { AskBlock } from '@shared/utils/extractAskBlocks';

/**
 * Replaces the generic picker for the Epic mode "Start the epic?" question.
 * Start epic turns planning off and starts the linked epic in this session
 * through the server, so it never depends on the agent reading an answer.
 */
export default function StartEpicCard({
  sessionId,
  ask,
  submitted,
  onSubmit,
}: {
  sessionId?: string | null;
  ask: AskBlock;
  submitted?: boolean;
  onSubmit?: (text: string) => void;
}) {
  const { sessions } = useApp();
  // The app's copy follows `session-updated`, so starts and pauses made by the
  // Planning toggle or another client reach this card.
  const live = (sessions as any[] | undefined)?.find((s: any) => s?.id === sessionId);
  // Seeded from the cached row; the fresh GET below still replaces it.
  const [session, setSession] = useState<any>(() => live ?? null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Bumped by every write to `session`; a GET only lands if nothing newer
  // arrived after it was sent.
  const version = useRef(0);
  const seenLive = useRef(live);

  const applySession = useCallback((row: any) => {
    version.current += 1;
    setSession((prev: any) => (prev ? { ...prev, ...row } : row));
  }, []);

  useEffect(() => {
    if (!sessionId) return;
    const sent = ++version.current;
    api
      .getSession(sessionId)
      .then((row: any) => {
        if (version.current === sent) setSession(row);
      })
      .catch(() => {});
  }, [sessionId, submitted]);

  // Only a context update after mount is newer than the GET.
  useEffect(() => {
    if (!live || live === seenLive.current) return;
    seenLive.current = live;
    applySession(live);
  }, [live, applySession]);

  const running = !!session && !epicPlanningOn(session);

  async function start() {
    if (!sessionId || pending) return;
    setPending(true);
    setError(null);
    try {
      const result: any = await api.startSessionEpic(sessionId);
      if (result?.session) applySession(result.session);
    } catch (err: any) {
      setError(err?.message || 'The epic did not start');
    } finally {
      setPending(false);
    }
  }

  return (
    <View style={styles.card} testID="start-epic-card">
      <View style={styles.header}>
        <Text style={styles.headerText}>{running ? 'Epic running' : 'Epic ready to start'}</Text>
      </View>
      <View style={styles.body}>
        {running ? (
          <Text style={styles.bodyText}>
            Planning is off. This session manages the epic and its first phase is running.
          </Text>
        ) : (
          <>
            <Text style={styles.bodyText}>
              Starting turns planning off and runs the first phase. This session stays in Epic mode
              and manages the epic.
            </Text>
            <View style={styles.actions}>
              <TouchableOpacity
                testID="start-epic-button"
                accessibilityRole="button"
                disabled={!sessionId || pending}
                onPress={() => void start()}
                style={[styles.primary, (!sessionId || pending) && styles.disabled]}
              >
                {pending ? (
                  <ActivityIndicator size="small" color={colors.white} />
                ) : (
                  <Text style={styles.primaryText}>Start epic</Text>
                )}
              </TouchableOpacity>
              {!submitted && onSubmit && (
                <TouchableOpacity
                  testID="keep-planning-button"
                  accessibilityRole="button"
                  disabled={pending}
                  onPress={() => onSubmit(keepPlanningAnswerText(ask))}
                  style={styles.secondary}
                >
                  <Text style={styles.secondaryText}>Keep planning</Text>
                </TouchableOpacity>
              )}
            </View>
          </>
        )}
        {error ? (
          <Text style={styles.error} accessibilityRole="alert">
            {error}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    borderWidth: 1,
    borderColor: colors.sky400,
    borderRadius: 8,
    overflow: 'hidden',
    marginVertical: 6,
    backgroundColor: colors.gray900,
  },
  header: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    backgroundColor: colors.gray800,
  },
  headerText: { color: colors.sky300, fontSize: 12, fontWeight: '600' },
  body: { padding: 12, gap: 8 },
  bodyText: { color: colors.gray200, fontSize: 14 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, alignItems: 'center' },
  primary: {
    backgroundColor: colors.blue600,
    borderRadius: 6,
    paddingHorizontal: 14,
    paddingVertical: 8,
    minWidth: 96,
    alignItems: 'center',
  },
  primaryText: { color: colors.white, fontSize: 14, fontWeight: '600' },
  secondary: {
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 6,
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  secondaryText: { color: colors.gray300, fontSize: 14 },
  disabled: { opacity: 0.6 },
  error: { color: colors.red400, fontSize: 12 },
});

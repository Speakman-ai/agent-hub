import React, { useCallback, useSyncExternalStore } from 'react';
import { Alert, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import {
  findingCheckSuggestionHeadline,
  TURN_INTO_CHECK_LABEL,
} from '@shared/utils/correctionCheck';
import type { RunSuggestionSnapshot } from '@shared/utils/findingCheckSuggestionStore';
import { findingCheckSuggestionStore, startCorrectionCheck } from '../utils/correctionCheck';
import { colors } from '../theme/colors';

const NO_SUGGESTIONS: RunSuggestionSnapshot = {
  projectId: null,
  suggestions: [],
  dismissed: new Set(),
};

function useRunCheckSuggestions(
  runId: string | null | undefined,
  round: number,
): RunSuggestionSnapshot {
  const subscribe = useCallback(
    (cb: () => void) =>
      runId ? findingCheckSuggestionStore.subscribe(runId, round, cb) : () => {},
    [runId, round],
  );
  const get = useCallback(
    () => (runId ? findingCheckSuggestionStore.getSnapshot(runId) : NO_SUGGESTIONS),
    [runId],
  );
  return useSyncExternalStore(subscribe, get, get);
}

/**
 * Port of web `RepeatedFindingSuggestions`: check suggestions for the repeated
 * finding patterns a Finalize run raised, on the run's latest round that
 * raised each one.
 */
export default function RepeatedFindingSuggestions({
  runId,
  round,
  onOpenSession,
}: {
  runId: string | null | undefined;
  round: number;
  onOpenSession?: (agentId: string, sessionId: string) => void;
}) {
  const { projectId, suggestions: all, dismissed } = useRunCheckSuggestions(runId, round);
  const suggestions = all.filter((s) => s.latestRoundInRun == null || s.latestRoundInRun === round);

  if (!projectId || suggestions.length === 0) return null;

  const toggle = async (key: string, dismiss: boolean) => {
    try {
      await findingCheckSuggestionStore.setDismissed(projectId, key, dismiss);
    } catch (e: any) {
      Alert.alert(dismiss ? 'Could not dismiss' : 'Could not undo', e?.message || 'Try again.');
    }
  };

  return (
    <View>
      {suggestions.map((s) =>
        dismissed.has(s.findingKey) ? (
          <View key={s.findingKey} style={styles.dismissedRow} testID="repeated-finding-dismissed">
            <Text style={styles.muted}>Suggestion dismissed for {s.filePath}.</Text>
            <TouchableOpacity
              accessibilityRole="button"
              onPress={() => toggle(s.findingKey, false)}
            >
              <Text style={styles.action}>Undo</Text>
            </TouchableOpacity>
          </View>
        ) : (
          <View key={s.findingKey} style={styles.card} testID="repeated-finding-suggestion">
            <Text style={styles.headline}>{findingCheckSuggestionHeadline(s)}</Text>
            <Text style={styles.file} numberOfLines={1}>
              {s.filePath}
            </Text>
            <View style={styles.examples}>
              {s.examples.map((e) =>
                e.name && e.agentId ? (
                  <TouchableOpacity
                    key={e.sessionId}
                    testID="repeated-finding-example"
                    accessibilityRole="link"
                    onPress={() => onOpenSession?.(e.agentId!, e.sessionId)}
                  >
                    <Text style={styles.link}>{e.name}</Text>
                  </TouchableOpacity>
                ) : (
                  <Text key={e.sessionId} style={styles.muted}>
                    Another user&apos;s session
                  </Text>
                ),
              )}
            </View>
            <View style={styles.actions}>
              {s.sourceFindingId ? (
                <TouchableOpacity
                  testID="repeated-finding-turn-into-check"
                  accessibilityRole="button"
                  onPress={() =>
                    startCorrectionCheck(
                      { sourceType: 'finding', sourceId: s.sourceFindingId!! },
                      onOpenSession,
                    )
                  }
                >
                  <Text style={styles.primary}>{TURN_INTO_CHECK_LABEL}</Text>
                </TouchableOpacity>
              ) : null}
              <TouchableOpacity
                testID="repeated-finding-dismiss"
                accessibilityRole="button"
                onPress={() => toggle(s.findingKey, true)}
              >
                <Text style={styles.muted}>Dismiss</Text>
              </TouchableOpacity>
            </View>
          </View>
        ),
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    borderWidth: 1,
    borderColor: colors.sky400,
    borderRadius: 8,
    padding: 10,
    marginTop: 6,
    marginBottom: 4,
  },
  headline: { fontSize: 12, color: colors.gray200, lineHeight: 17 },
  file: { fontSize: 10, color: colors.gray500, marginTop: 2, fontFamily: 'monospace' },
  examples: { flexDirection: 'row', flexWrap: 'wrap', gap: 10, marginTop: 4 },
  link: { fontSize: 12, color: colors.sky300, textDecorationLine: 'underline' },
  actions: { flexDirection: 'row', gap: 16, marginTop: 6 },
  primary: { fontSize: 12, color: colors.sky300, fontWeight: '600' },
  action: { fontSize: 12, color: colors.gray300 },
  muted: { fontSize: 12, color: colors.gray500 },
  dismissedRow: { flexDirection: 'row', gap: 8, marginTop: 6, alignItems: 'center' },
});

/**
 * Review with another engine for a Finalize run whose machine review could
 * not start the reviewer's engine: the timeline note and the Finalize bar
 * both use the on-demand review picker, so it reads and behaves the same.
 * Picking restarts Finalize with that engine for its review on the machine;
 * Finalize never switches engine on its own.
 */
import React, { useMemo } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import {
  noUsableReviewEngineText,
  parseFinalizeReviewEngineChoice,
} from '@shared/utils/engineStartFailure';
import { api } from '../utils/api';
import { colors } from '../theme/colors';
import { OtherEngineChoice } from './OnDemandReview';

export function restartFinalizeWithEngine(
  target: { projectId: string; cardId: string | null; sessionId: string },
  engine: string,
  remember: boolean,
) {
  const body = { reviewerEngine: engine, rememberReviewerEngine: remember };
  return target.cardId
    ? api.startFinalizeRun(target.projectId, target.cardId, body)
    : api.startFinalizeRunForSession(target.projectId, target.sessionId, body);
}

export function FinalizeEngineChoice({
  projectId,
  cardId,
  sessionId,
  machine,
  engineChoices,
}: {
  projectId: string;
  cardId: string | null;
  sessionId: string;
  machine: string;
  engineChoices: string[];
}) {
  return (
    <OtherEngineChoice
      sessionId={sessionId}
      choices={engineChoices}
      machine={machine}
      idPrefix="finalize-review"
      emptyText={noUsableReviewEngineText(machine)}
      onPick={(engine, remember) =>
        restartFinalizeWithEngine({ projectId, cardId, sessionId }, engine, remember)
      }
    />
  );
}

/** The Finalize stop note that carries the engine choice, in the chat timeline. */
export function FinalizeReviewEngineBlock({
  message,
}: {
  message: { content?: string; metadata?: unknown };
}) {
  const choice = useMemo(
    () => parseFinalizeReviewEngineChoice(message.metadata),
    [message.metadata],
  );
  if (!choice) return null;
  return (
    <View style={styles.container} testID="finalize-review-engine-block">
      <View style={styles.card}>
        <Text style={styles.text}>{message.content}</Text>
        <FinalizeEngineChoice
          projectId={choice.projectId}
          cardId={choice.cardId}
          sessionId={choice.sessionId}
          machine={choice.machine}
          engineChoices={choice.engineChoices}
        />
      </View>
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
  text: { color: colors.gray300, fontSize: 12 },
});

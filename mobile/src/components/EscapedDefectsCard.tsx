import React, { useCallback, useState } from 'react';
import { StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import {
  ESCAPED_DEFECT_KIND_LABELS,
  PROPOSED_CASE_NOTE,
  escapedDefectCardName,
  escapedDefectReason,
  type EscapedDefectLink,
} from '@shared/utils/escapedDefects';
import { causeChoices, useEscapedDefects } from '@shared/hooks/useEscapedDefects';
import { useEventsMissed } from '../hooks/useEventsMissed';
import { api } from '../utils/api';
import { caseListEvents } from '../utils/caseListEvents';
import { colors } from '../theme/colors';

function Action({
  label,
  disabled,
  onPress,
}: {
  label: string;
  disabled: boolean;
  onPress: () => void;
}) {
  return (
    <TouchableOpacity
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={[styles.action, disabled && styles.dimmed]}
    >
      <Text style={styles.actionText}>{label}</Text>
    </TouchableOpacity>
  );
}

/**
 * On the card of a production problem: the merged cards that may have caused it.
 * On a merged card: the problems traced to it. Nothing for any other card.
 */
export default function EscapedDefectsCard({
  projectId,
  cardId,
  onOpenCard,
}: {
  projectId: string;
  cardId: string;
  onOpenCard: (card: unknown) => void;
}) {
  const subscribeMissed = useEventsMissed();
  const subscribe = useCallback(
    (project: string, changed: () => void) => {
      const offEvents = caseListEvents.subscribe((event) => {
        if (event.type === 'kanban_update' && event.projectId === project) changed();
      });
      const offMissed = subscribeMissed(changed);
      return () => {
        offEvents();
        offMissed();
      };
    },
    [subscribeMissed],
  );
  const defects = useEscapedDefects({ projectId, cardId }, { api, subscribe });
  const { links, busy, choosing, cards, error } = defects;
  const [query, setQuery] = useState('');
  if (!links) return null;
  const { suspectedCauses, escapedDefects, proposedCase } = links;
  if (suspectedCauses.length + escapedDefects.length === 0) return null;

  const row = (link: EscapedDefectLink, side: 'cause' | 'defect') => {
    const card = link[side];
    const removed = link.state === 'removed';
    const open = async () => {
      const target = card.cardId && (await defects.findCard(card.cardId));
      if (target) onOpenCard(target);
    };
    return (
      <View
        key={link.id}
        style={[styles.row, removed && styles.dimmed]}
        testID="escaped-defect-link"
      >
        {side === 'defect' && card.cardTitle === null ? (
          <Text style={styles.title}>{link.defect.title}</Text>
        ) : (
          <TouchableOpacity
            accessibilityRole="link"
            disabled={card.cardTitle === null}
            onPress={() => void open()}
          >
            <Text style={[styles.title, removed && styles.struck]} numberOfLines={2}>
              {escapedDefectCardName(card)}
            </Text>
          </TouchableOpacity>
        )}
        <Text style={styles.reason}>
          {side === 'defect' ? `${ESCAPED_DEFECT_KIND_LABELS[link.defect.kind]}. ` : ''}
          {escapedDefectReason(link)}
        </Text>
        <View style={styles.actions}>
          {link.state !== 'confirmed' && (
            <Action
              label={removed ? 'Restore' : 'Confirm'}
              disabled={busy}
              onPress={() => void defects.confirm(link)}
            />
          )}
          {!removed && (
            <>
              <Action
                label="Change cause"
                disabled={busy}
                onPress={() => {
                  setQuery('');
                  if (choosing === link.id) defects.stopChoosing();
                  else defects.startChoosing(link);
                }}
              />
              <Action label="Remove" disabled={busy} onPress={() => void defects.remove(link)} />
            </>
          )}
        </View>
        {choosing === link.id && (
          <View style={styles.picker}>
            <TextInput
              accessibilityLabel="Search the card that caused it"
              style={styles.input}
              value={query}
              onChangeText={setQuery}
              placeholder="Search by title or #number"
              placeholderTextColor={colors.gray600}
            />
            {cards === null ? (
              <Text style={styles.reason}>Loading cards...</Text>
            ) : (
              causeChoices(
                cards,
                query,
                new Set([link.cause.cardId, link.defect.cardId ?? '']),
              ).map((choice) => (
                <TouchableOpacity
                  key={choice.id}
                  accessibilityRole="button"
                  disabled={busy}
                  onPress={() => void defects.chooseCause(link, choice.id)}
                  style={styles.choice}
                >
                  <Text style={styles.choiceText} numberOfLines={1}>
                    {`${choice.short_id ? `#${choice.short_id} ` : ''}${choice.title}`}
                  </Text>
                </TouchableOpacity>
              ))
            )}
          </View>
        )}
      </View>
    );
  };

  return (
    <View testID="escaped-defects">
      {suspectedCauses.length > 0 && <Text style={styles.heading}>Suspected cause</Text>}
      {suspectedCauses.map((link) => row(link, 'cause'))}
      {escapedDefects.length > 0 && <Text style={styles.heading}>Escaped defect</Text>}
      {escapedDefects.map((link) => row(link, 'defect'))}
      {proposedCase && (
        <View style={styles.row} testID="proposed-defect-case">
          <Text style={styles.proposed}>Proposed acceptance case</Text>
          <Text style={styles.title}>{proposedCase.title}</Text>
          <Text style={styles.reason}>{proposedCase.steps}</Text>
          <Text style={styles.reason}>{`Expected: ${proposedCase.expected}`}</Text>
          <Text style={styles.reason}>{PROPOSED_CASE_NOTE}</Text>
          <View style={styles.actions}>
            <Action
              label="Add to acceptance cases"
              disabled={busy}
              onPress={() => void defects.addProposed(proposedCase.linkId)}
            />
            <Action
              label="Dismiss"
              disabled={busy}
              onPress={() => void defects.dismissProposed(proposedCase.linkId)}
            />
          </View>
        </View>
      )}
      {error ? <Text style={styles.error}>{error}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  heading: { color: colors.gray400, fontSize: 12, fontWeight: '600', marginTop: 16 },
  row: {
    marginTop: 8,
    padding: 10,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: colors.gray800,
    backgroundColor: colors.gray900,
  },
  dimmed: { opacity: 0.6 },
  struck: { textDecorationLine: 'line-through' },
  proposed: { color: colors.amber400, fontSize: 12 },
  title: { color: colors.gray200, fontSize: 14 },
  reason: { color: colors.gray500, fontSize: 12, marginTop: 2 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', marginTop: 4 },
  action: { paddingVertical: 8, paddingRight: 16 },
  actionText: { color: colors.indigo300, fontSize: 13 },
  picker: { marginTop: 6 },
  input: {
    color: colors.gray100,
    backgroundColor: colors.gray800,
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 13,
  },
  choice: { paddingVertical: 10 },
  choiceText: { color: colors.gray300, fontSize: 13 },
  error: { color: colors.red400, fontSize: 12, marginTop: 6 },
});

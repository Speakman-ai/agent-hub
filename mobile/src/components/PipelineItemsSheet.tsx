import React from 'react';
import {
  ActivityIndicator,
  Modal,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { api } from '../utils/api';
import { colors } from '../theme/colors';
import { cardShortLabel } from '../utils/kanbanCard';
import { usePipelineItems } from '@shared/hooks/usePipelineMetrics';
import { escapedDefectCardName, escapedDefectReason } from '@shared/utils/escapedDefects';
import type { PipelineItem, PipelineMetrics } from '@shared/utils/pipelineMetrics';
import {
  PIPELINE_ITEMS_EMPTY,
  PIPELINE_ITEMS_TITLES,
  pipelineAgentName,
  pipelineDefects,
  pipelineItemDetail,
  pipelinePeriodLabel,
  truncatedNote,
  type PipelineItemsTarget,
} from '@shared/utils/pipelineFigures';

export interface PipelineLinks {
  onOpenCard: (cardId: string) => void;
  onOpenSession: (agentId: string, sessionId: string) => void;
}

function Link({ label, onPress }: { label: string; onPress: () => void }) {
  return (
    <TouchableOpacity onPress={onPress} accessibilityRole="link" hitSlop={6}>
      <Text style={styles.link}>{label}</Text>
    </TouchableOpacity>
  );
}

/** The changes, cards or defects behind one pipeline figure. */
export default function PipelineItemsSheet({
  projectId,
  target,
  window: period,
  agents,
  onClose,
  onOpenCard,
  onOpenSession,
}: PipelineLinks & {
  projectId: string;
  target: PipelineItemsTarget;
  window: PipelineMetrics['window'];
  agents?: ReadonlyArray<{ id: string; name?: string }>;
  onClose: () => void;
}) {
  const { list, error } = usePipelineItems(projectId, target, period, api);
  const defects = pipelineDefects(list?.defects ?? []);
  const shown = target.figure === 'escaped_defects' ? defects.length : (list?.items.length ?? 0);
  const more = list && truncatedNote(shown, list.total);

  // The sheet covers the next screen unless it is closed first.
  const openCard = (cardId: string) => {
    onClose();
    onOpenCard(cardId);
  };
  const itemRow = (item: PipelineItem) => {
    const { card, session } = item;
    const label = cardShortLabel(card.card_prefix, card.short_id);
    const detail = pipelineItemDetail(target.figure, item);
    return (
      <View key={`${card.id}:${item.pr_url}:${item.merged_at}`} style={styles.row}>
        <Link
          label={label ? `${label} ${card.title}` : card.title}
          onPress={() => openCard(card.id)}
        />
        {detail ? <Text style={styles.detail}>{detail}</Text> : null}
        <Text style={styles.meta}>
          {`${pipelineAgentName(item.agent_id, agents)}, merged ${pipelinePeriodLabel(item.merged_at, 'day')}${item.pr_number === null ? '' : ` as #${item.pr_number}`}`}
        </Text>
        {session ? (
          <Link
            label={item.run_id ? 'Open session of the Finalize run' : 'Open session'}
            onPress={() => {
              onClose();
              onOpenSession(session.agent_id, session.id);
            }}
          />
        ) : (
          <Text style={styles.meta}>Session deleted</Text>
        )}
      </View>
    );
  };

  return (
    <Modal visible transparent animationType="slide" onRequestClose={onClose}>
      <View style={styles.backdrop}>
        <View style={styles.sheet} testID="pipeline-items">
          <View style={styles.header}>
            <View style={styles.headerText}>
              <Text style={styles.title}>{PIPELINE_ITEMS_TITLES[target.figure]}</Text>
              <Text style={styles.meta}>
                {target.agentId === undefined
                  ? ''
                  : `${pipelineAgentName(target.agentId, agents)}. `}
                {`Merged ${pipelinePeriodLabel(period.since, 'day')} to ${pipelinePeriodLabel(period.until, 'day')}.`}
              </Text>
            </View>
            <TouchableOpacity onPress={onClose} accessibilityRole="button" hitSlop={8}>
              <Text style={styles.link}>Close</Text>
            </TouchableOpacity>
          </View>
          <ScrollView>
            {error ? <Text style={styles.error}>{error}</Text> : null}
            {!list && !error ? <ActivityIndicator color={colors.gray400} /> : null}
            {list && list.total === 0 ? (
              <Text style={styles.detail}>{PIPELINE_ITEMS_EMPTY[target.figure]}</Text>
            ) : null}
            {list?.items.map(itemRow)}
            {defects.map((defect) => {
              const { cardId } = defect;
              return (
                <View key={defect.key} style={styles.row}>
                  {cardId ? (
                    <Link label={defect.name} onPress={() => openCard(cardId)} />
                  ) : (
                    <Text style={styles.name}>{defect.name}</Text>
                  )}
                  <Text style={styles.meta}>{defect.detail}</Text>
                  {defect.causes.map((link) => (
                    <View key={link.id} style={styles.cause}>
                      <Text style={styles.meta}>Caused by</Text>
                      {link.cause.cardTitle === null ? (
                        <Text style={styles.name}>{escapedDefectCardName(link.cause)}</Text>
                      ) : (
                        <Link
                          label={escapedDefectCardName(link.cause)}
                          onPress={() => openCard(link.cause.cardId)}
                        />
                      )}
                      <Text style={styles.meta}>{escapedDefectReason(link)}</Text>
                    </View>
                  ))}
                </View>
              );
            })}
            {more ? <Text style={styles.meta}>{more}</Text> : null}
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, justifyContent: 'flex-end', backgroundColor: colors.black60 },
  sheet: {
    maxHeight: '80%',
    backgroundColor: colors.gray900,
    borderTopLeftRadius: 16,
    borderTopRightRadius: 16,
    padding: 16,
    paddingBottom: 32,
    gap: 12,
  },
  header: { flexDirection: 'row', justifyContent: 'space-between', gap: 12 },
  headerText: { flexShrink: 1 },
  title: { color: colors.gray100, fontSize: 16, fontWeight: '600' },
  row: {
    gap: 2,
    paddingVertical: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.gray700,
  },
  cause: { marginTop: 6, paddingLeft: 10, borderLeftWidth: 1, borderLeftColor: colors.gray700 },
  name: { color: colors.gray200, fontSize: 14 },
  detail: { color: colors.gray300, fontSize: 12 },
  meta: { color: colors.gray400, fontSize: 12 },
  link: { color: colors.blue400, fontSize: 14 },
  error: { color: colors.red400, fontSize: 13 },
});

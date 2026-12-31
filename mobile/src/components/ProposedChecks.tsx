import React, { useCallback, useEffect, useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import {
  CHECK_PROPOSAL_TRIGGER_LABELS,
  HIDDEN_EVIDENCE,
  HIDDEN_PROPOSAL,
  PROPOSED_CHECK_KIND_LABELS,
  checkEvidenceCardName,
  type CheckProposal,
} from '@shared/utils/checkProposals';
import { api } from '../utils/api';
import { isAdminPlus } from '../utils/auth';
import { formatDateTime } from '../utils/time';
import { colors } from '../theme/colors';

const SHOWN_EVIDENCE = 3;

/**
 * Checks the Hub proposes because a mistake keeps coming back, waiting for a person
 * (mobile parity with the web ProposedChecks).
 */
export default function ProposedChecks({
  projectId,
  refreshKey,
  onOpenSession,
  onOpenCard,
}: {
  projectId: string | null | undefined;
  refreshKey?: unknown;
  onOpenSession?: (args: { sessionId: string; agentId?: string | null }) => void;
  onOpenCard?: (projectId: string, cardId: string) => void;
}) {
  const canDecide = isAdminPlus();
  const [loaded, setLoaded] = useState<{ projectId: string; proposals: CheckProposal[] } | null>(
    null,
  );
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    if (!projectId) return;
    let current = true;
    api
      .getCheckProposals(projectId)
      .then(({ proposals }) => {
        if (current) setLoaded({ projectId, proposals });
      })
      .catch((err: unknown) => console.error('Failed to load proposed checks:', err));
    return () => {
      current = false;
    };
  }, [projectId, refreshKey, reload]);

  const decide = useCallback(
    async (id: string, action: 'approve' | 'dismiss') => {
      if (!projectId) return;
      setBusyId(id);
      setError(null);
      try {
        await api.decideCheckProposal(projectId, id, action);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyId(null);
        setReload((n) => n + 1);
      }
    },
    [projectId],
  );

  const proposals = loaded?.projectId === projectId ? (loaded?.proposals ?? []) : [];
  if (!projectId || (proposals.length === 0 && !error)) return null;

  return (
    <View style={styles.section} testID="proposed-checks">
      <Text style={styles.title}>Proposed checks ({proposals.length})</Text>
      <Text style={styles.hint}>
        The same mistake keeps coming back, and a check could catch it. Approving puts this text on
        the card, where the whole project reads it, and releases the card to be built. Dismissing
        cancels the card, and the same cause is not proposed again for 90 days.
      </Text>
      {error ? <Text style={styles.error}>{error}</Text> : null}
      {proposals.map((p) => {
        const newest = [...p.evidence].reverse();
        const all = expanded.has(p.id);
        return (
          <View key={p.id} style={styles.row} testID={`proposed-check-${p.id}`}>
            <Text style={styles.kind}>{PROPOSED_CHECK_KIND_LABELS[p.checkKind]}</Text>
            <Text style={styles.meta}>{CHECK_PROPOSAL_TRIGGER_LABELS[p.trigger]}</Text>
            {p.draft ? (
              <>
                <Text style={styles.name}>{p.draft.title}</Text>
                <Text style={styles.mistake}>{p.draft.mistake}</Text>
                <View style={styles.box}>
                  <Text style={styles.boxLabel}>Check to build</Text>
                  <Text style={styles.check}>{p.draft.check}</Text>
                </View>
              </>
            ) : (
              <Text style={styles.mistake}>{HIDDEN_PROPOSAL}</Text>
            )}
            <Text style={styles.evidenceTitle}>Evidence ({p.evidence.length})</Text>
            {(all ? newest : newest.slice(0, SHOWN_EVIDENCE)).map((e) => {
              const cardName = checkEvidenceCardName(e);
              const { cardId, sessionId, agentId } = e;
              return (
                <View key={e.ref} style={styles.evidence}>
                  <Text style={styles.evidenceText}>{e.text ?? HIDDEN_EVIDENCE}</Text>
                  <View style={styles.metaRow}>
                    <Text style={styles.meta}>
                      {formatDateTime(new Date(e.at).toISOString(), {
                        dateStyle: 'short',
                        timeStyle: 'short',
                      })}
                    </Text>
                    {cardId && e.cardTitle !== null && onOpenCard ? (
                      <TouchableOpacity onPress={() => onOpenCard(projectId, cardId)} hitSlop={8}>
                        <Text style={styles.link}>{cardName}</Text>
                      </TouchableOpacity>
                    ) : cardName ? (
                      <Text style={styles.meta}>{cardName}</Text>
                    ) : null}
                    {sessionId && onOpenSession ? (
                      <TouchableOpacity
                        onPress={() => onOpenSession({ sessionId, agentId })}
                        hitSlop={8}
                      >
                        <Text style={styles.link}>Open session</Text>
                      </TouchableOpacity>
                    ) : null}
                  </View>
                </View>
              );
            })}
            {!all && newest.length > SHOWN_EVIDENCE ? (
              <TouchableOpacity
                onPress={() => setExpanded(new Set([...expanded, p.id]))}
                hitSlop={8}
              >
                <Text style={styles.link}>Show all {newest.length}</Text>
              </TouchableOpacity>
            ) : null}
            {canDecide ? (
              <View style={styles.actions}>
                <TouchableOpacity
                  style={styles.approve}
                  disabled={busyId !== null || !p.draft}
                  onPress={() => decide(p.id, 'approve')}
                  testID={`approve-check-${p.id}`}
                >
                  <Text style={styles.approveText}>{busyId === p.id ? 'Working…' : 'Approve'}</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={styles.dismiss}
                  disabled={busyId !== null}
                  onPress={() => decide(p.id, 'dismiss')}
                  testID={`dismiss-check-${p.id}`}
                >
                  <Text style={styles.dismissText}>Dismiss</Text>
                </TouchableOpacity>
                {p.card && onOpenCard ? (
                  <TouchableOpacity onPress={() => onOpenCard(projectId, p.card!.id)} hitSlop={8}>
                    <Text style={styles.link}>Open its card</Text>
                  </TouchableOpacity>
                ) : null}
              </View>
            ) : (
              <Text style={styles.meta}>Deciding requires the Admin role.</Text>
            )}
          </View>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  section: {
    borderWidth: 1,
    borderColor: colors.sky500_15,
    borderRadius: 12,
    padding: 12,
    marginBottom: 12,
  },
  title: { fontSize: 13, fontWeight: '600', color: colors.sky300, marginBottom: 4 },
  hint: { fontSize: 10, color: colors.gray500, lineHeight: 14, marginBottom: 6 },
  error: { fontSize: 11, color: colors.red400, marginBottom: 6 },
  row: { borderTopWidth: 1, borderTopColor: colors.sky500_15, paddingVertical: 10 },
  kind: { fontSize: 10, fontWeight: '600', color: colors.sky400 },
  name: { fontSize: 12, fontWeight: '500', color: colors.gray200, marginTop: 4 },
  mistake: { fontSize: 11, color: colors.gray400, marginTop: 2 },
  box: { backgroundColor: colors.gray900, borderRadius: 6, padding: 8, marginTop: 6 },
  boxLabel: { fontSize: 9, color: colors.gray500, marginBottom: 2 },
  check: { fontSize: 12, color: colors.emerald300 },
  evidenceTitle: { fontSize: 10, color: colors.gray500, marginTop: 8 },
  evidence: { marginTop: 4 },
  evidenceText: { fontSize: 11, color: colors.gray300 },
  metaRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 10, alignItems: 'center' },
  meta: { fontSize: 10, color: colors.gray500 },
  link: { fontSize: 10, color: colors.indigo400 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 8, alignItems: 'center' },
  approve: {
    backgroundColor: colors.emerald700,
    borderRadius: 6,
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  approveText: { fontSize: 11, fontWeight: '600', color: colors.white },
  dismiss: {
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 6,
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  dismissText: { fontSize: 11, color: colors.gray300 },
});

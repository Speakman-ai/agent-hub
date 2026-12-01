import React, { useCallback, useEffect, useState } from 'react';
import { StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { api } from '../utils/api';
import { hasRole, getUserRole } from '../utils/auth';
import { colors } from '../theme/colors';
import ReflectorEvidence from './ReflectorEvidence';

const OP_LABEL: Record<string, string> = {
  add: 'add entry',
  update: 'update entry',
  retire: 'retire entry',
};

/**
 * Review queue for MEMORY.md changes the reflector proposed (mobile parity
 * with the web PendingMemoryChanges). All text is untrusted and rendered as
 * plain <Text>. Approve/reject is Admin+ and a reflector proposal needs a
 * signed-in person (server-enforced). A stale item approves against the
 * current entry text shown here, never text the reviewer has not seen.
 */
export default function PendingMemoryChanges({
  projectId,
  refreshKey,
  onOpenSession,
}: {
  projectId: string | null | undefined;
  refreshKey?: unknown;
  onOpenSession?: (args: { sessionId: string; agentId?: string | null }) => void;
}) {
  const canReview = hasRole('Admin') || !getUserRole();
  const [proposals, setProposals] = useState<any[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [rejectingId, setRejectingId] = useState<string | null>(null);
  const [rejectReason, setRejectReason] = useState('');

  const load = useCallback(() => {
    if (!projectId) {
      setProposals([]);
      return;
    }
    Promise.resolve()
      .then(() => api.getMemoryProposals(projectId))
      .then((data: any) => setProposals(Array.isArray(data?.proposals) ? data.proposals : []))
      .catch(() => setProposals([]));
  }, [projectId]);

  useEffect(() => {
    load();
  }, [load, refreshKey]);

  const review = useCallback(
    async (p: any, action: 'approve' | 'reject') => {
      if (!projectId) return;
      setBusyId(p.id);
      setError(null);
      try {
        if (action === 'approve') {
          await api.approveMemoryProposal(
            projectId,
            p.id,
            p.stale && p.target ? p.target.text : undefined,
          );
        } else {
          await api.rejectMemoryProposal(projectId, p.id, rejectReason.trim() || undefined);
        }
        setRejectingId(null);
        setRejectReason('');
      } catch (err: any) {
        setError(err?.message || String(err));
      } finally {
        setBusyId(null);
        load();
      }
    },
    [projectId, rejectReason, load],
  );

  if (!proposals.length) return null;

  return (
    <View style={styles.section} testID="pending-memory-changes">
      <Text style={styles.title}>Pending memory changes ({proposals.length})</Text>
      <Text style={styles.hint}>
        The reflector proposed these changes to the project&apos;s MEMORY.md after failed sessions.
        Memory reaches every later session, so check the source session before approving.
      </Text>
      {error ? <Text style={styles.error}>{error}</Text> : null}
      {proposals.map((p: any) => {
        const delta = p.delta || {};
        const targetGone = delta.op !== 'add' && (!p.target || p.target.status !== 'active');
        return (
          <View key={p.id} style={styles.row} testID={`pending-memory-${p.id}`}>
            <View style={styles.badgeRow}>
              <View style={[styles.badge, { backgroundColor: colors.teal900_30 }]}>
                <Text style={[styles.badgeText, { color: colors.teal300 }]}>
                  memory · {OP_LABEL[delta.op] ?? delta.op}
                </Text>
              </View>
              {p.origin === 'reflector' ? (
                <View style={[styles.badge, { backgroundColor: colors.purple900_40 }]}>
                  <Text style={[styles.badgeText, { color: colors.purple400 }]}>reflector</Text>
                </View>
              ) : null}
            </View>
            {delta.op !== 'add' ? (
              <View style={styles.box}>
                <Text style={styles.boxLabel}>Current entry {delta.id}</Text>
                <Text style={styles.current} testID={`memory-current-${p.id}`}>
                  {p.target
                    ? `${p.target.text}${p.target.status !== 'active' ? ' (retired)' : ''}`
                    : 'This entry no longer exists.'}
                </Text>
              </View>
            ) : null}
            <View style={styles.box}>
              <Text style={styles.boxLabel}>
                {delta.op === 'add'
                  ? `Will add${delta.section ? ` under "${delta.section}"` : ''}`
                  : delta.op === 'update'
                    ? 'Will change it to'
                    : 'Will retire it because'}
              </Text>
              <Text style={styles.proposed} testID={`memory-proposed-${p.id}`}>
                {delta.op === 'retire' ? delta.reason : delta.text}
              </Text>
            </View>
            {p.stale && !targetGone ? (
              <Text style={styles.warn} testID={`memory-stale-${p.id}`}>
                This entry changed since the proposal was made. Read the current entry above;
                approving applies the change to that text.
              </Text>
            ) : null}
            {targetGone ? (
              <Text style={styles.warn}>
                The entry is no longer active, so this change cannot be applied. Reject it.
              </Text>
            ) : null}
            {p.evidence ? (
              <ReflectorEvidence id={p.id} evidence={p.evidence} kind="memory" />
            ) : null}
            <View style={styles.metaRow}>
              <Text style={styles.meta}>{p.createdAt}</Text>
              {p.sessionId && onOpenSession ? (
                <TouchableOpacity
                  onPress={() => onOpenSession({ sessionId: p.sessionId, agentId: null })}
                  hitSlop={8}
                >
                  <Text style={styles.link}>view source session</Text>
                </TouchableOpacity>
              ) : null}
            </View>
            {canReview ? (
              <View style={styles.actions}>
                {!targetGone ? (
                  <TouchableOpacity
                    style={styles.approve}
                    disabled={busyId === p.id}
                    onPress={() => review(p, 'approve')}
                    testID={`approve-memory-${p.id}`}
                  >
                    <Text style={styles.approveText}>
                      {busyId === p.id
                        ? 'Working…'
                        : p.stale
                          ? '✓ Approve against current text'
                          : '✓ Approve'}
                    </Text>
                  </TouchableOpacity>
                ) : null}
                {rejectingId === p.id ? (
                  <>
                    <TextInput
                      value={rejectReason}
                      onChangeText={setRejectReason}
                      placeholder="Reason (optional)"
                      placeholderTextColor={colors.gray600}
                      style={styles.reason}
                    />
                    <TouchableOpacity
                      style={styles.reject}
                      disabled={busyId === p.id}
                      onPress={() => review(p, 'reject')}
                      testID={`reject-memory-${p.id}`}
                    >
                      <Text style={styles.rejectText}>✕ Confirm reject</Text>
                    </TouchableOpacity>
                  </>
                ) : (
                  <TouchableOpacity style={styles.outline} onPress={() => setRejectingId(p.id)}>
                    <Text style={styles.outlineText}>✕ Reject</Text>
                  </TouchableOpacity>
                )}
              </View>
            ) : (
              <Text style={styles.meta}>Approving requires the Admin role.</Text>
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
    borderColor: colors.teal900_30,
    borderRadius: 12,
    padding: 12,
    marginBottom: 12,
  },
  title: { fontSize: 13, fontWeight: '600', color: colors.teal300, marginBottom: 4 },
  hint: { fontSize: 10, color: colors.gray500, lineHeight: 14, marginBottom: 6 },
  error: { fontSize: 11, color: colors.red400, marginBottom: 6 },
  row: {
    borderTopWidth: 1,
    borderTopColor: colors.teal900_30,
    paddingTop: 10,
    marginTop: 4,
    marginBottom: 6,
  },
  badgeRow: { flexDirection: 'row', gap: 6, marginBottom: 6 },
  badge: { borderRadius: 4, paddingHorizontal: 6, paddingVertical: 2 },
  badgeText: { fontSize: 10, fontWeight: '500' },
  box: { backgroundColor: colors.gray900, borderRadius: 6, padding: 8, marginTop: 6 },
  boxLabel: { fontSize: 9, color: colors.gray500, marginBottom: 2 },
  current: { fontSize: 12, color: colors.gray300 },
  proposed: { fontSize: 12, color: colors.emerald300 },
  warn: { fontSize: 11, color: colors.amber400, marginTop: 6 },
  metaRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 10, marginTop: 4, alignItems: 'center' },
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
  reject: {
    backgroundColor: colors.red900_50,
    borderRadius: 6,
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  rejectText: { fontSize: 11, fontWeight: '600', color: colors.red400 },
  outline: {
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 6,
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  outlineText: { fontSize: 11, color: colors.gray300 },
  reason: {
    flex: 1,
    minWidth: 140,
    borderWidth: 1,
    borderColor: colors.gray700,
    backgroundColor: colors.gray900,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 6,
    fontSize: 11,
    color: colors.gray100,
  },
});

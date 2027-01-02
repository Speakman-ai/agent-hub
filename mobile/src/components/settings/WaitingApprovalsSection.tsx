import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import {
  approvalSourceLabel,
  approvalsForSettings,
  describeApproval,
  formatApprovalExpiry,
} from '@shared/utils/approvals';
import { formatPolicyDomain } from '@shared/utils/desktopAppPolicy';
import { usePendingApprovals } from '../../hooks/usePendingApprovals';
import { colors } from '../../theme/colors';
import ApprovalActions from '../ApprovalActions';

/** Settings → Approvals: what self-running projects wait for. Nothing when that is nothing. */
export default function WaitingApprovalsSection() {
  const { pending, drop } = usePendingApprovals();
  const waiting = approvalsForSettings(pending);
  if (waiting.length === 0) return null;

  return (
    <View style={styles.container} testID="waiting-approvals">
      <Text style={styles.title}>Waiting for you</Text>
      <Text style={styles.subtitle}>
        What your self-running projects asked and do not do without your answer.
      </Text>
      {waiting.map((a) => (
        <View key={a.id} style={styles.card} testID="waiting-approval">
          <Text style={styles.small}>{approvalSourceLabel(a)}</Text>
          <Text style={styles.what}>{describeApproval(a)}</Text>
          <Text style={styles.small}>
            {a.domain ? `on ${formatPolicyDomain(a.domain)} · ` : ''}
            {formatApprovalExpiry(a.expiresAt)}
          </Text>
          {a.details ? <Text style={styles.small}>{a.details}</Text> : null}
          <ApprovalActions approval={a} onSettled={drop} testIDPrefix="waiting-approval" />
        </View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { gap: 12, marginBottom: 24 },
  title: { color: colors.white, fontSize: 18, fontWeight: '600' },
  subtitle: { color: colors.gray400, fontSize: 13 },
  card: {
    gap: 6,
    borderWidth: 1,
    borderColor: colors.gray800,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  what: { color: colors.gray200, fontSize: 14 },
  small: { color: colors.gray400, fontSize: 12 },
});

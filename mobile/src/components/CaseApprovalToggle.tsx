import React, { useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import {
  CASE_APPROVAL_LABELS,
  caseApprovalOf,
  sessionHasCaseApproval,
} from '@shared/utils/acceptanceCaseReview';
import type { AcceptanceCaseApproval } from '@shared/utils/acceptanceCases';
import { colors } from '../theme/colors';

const HINTS: Record<AcceptanceCaseApproval, string> = {
  person: 'You approve the acceptance cases of this session. Tap to let Agent Hub approve them.',
  auto: 'Agent Hub approves the acceptance cases of this session. Tap to approve them yourself.',
};

/** Who approves the session's acceptance cases. Settled once they are approved. */
export default function CaseApprovalToggle({
  session,
  agentRole,
  disabled = false,
  onChange,
  onError,
}: {
  session: any;
  agentRole?: string | null;
  disabled?: boolean;
  onChange: (patch: { acceptance_case_approval: AcceptanceCaseApproval }) => Promise<unknown>;
  onError: (message: string) => void;
}) {
  const [pending, setPending] = useState(false);
  if (!sessionHasCaseApproval(session, { agentRole })) return null;

  const value = caseApprovalOf(session.acceptance_case_approval);
  const auto = value === 'auto';
  const approved = session.acceptance_case_state === 'approved';
  const off = disabled || pending || approved;

  async function toggle() {
    setPending(true);
    try {
      await onChange({ acceptance_case_approval: auto ? 'person' : 'auto' });
    } catch (err: any) {
      onError(err?.message || 'Could not change who approves the acceptance cases');
    } finally {
      setPending(false);
    }
  }

  return (
    <TouchableOpacity
      testID="case-approval-toggle"
      accessibilityRole="switch"
      accessibilityState={{ checked: auto, disabled: off }}
      accessibilityLabel={`Acceptance cases: ${CASE_APPROVAL_LABELS.auto}`}
      accessibilityHint={approved ? undefined : HINTS[value]}
      disabled={off}
      onPress={() => void toggle()}
      style={[styles.row, off && styles.off]}
    >
      <View style={[styles.track, auto && styles.trackOn]}>
        <View style={[styles.thumb, auto && styles.thumbOn]} />
      </View>
      <Text style={styles.text}>
        <Text style={styles.prefix}>Cases: </Text>
        {CASE_APPROVAL_LABELS[value]}
        {approved ? <Text style={styles.prefix}> (already approved)</Text> : null}
      </Text>
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  row: {
    alignSelf: 'stretch',
    minHeight: 36,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: colors.gray700,
    backgroundColor: colors.gray900,
  },
  off: { opacity: 0.6 },
  track: { width: 24, height: 14, borderRadius: 7, padding: 2, backgroundColor: colors.gray600 },
  trackOn: { backgroundColor: colors.indigo400 },
  thumb: { width: 10, height: 10, borderRadius: 5, backgroundColor: colors.white },
  thumbOn: { alignSelf: 'flex-end' },
  text: { flexShrink: 1, fontSize: 10, fontWeight: '600', color: colors.gray200 },
  prefix: { color: colors.gray400 },
});

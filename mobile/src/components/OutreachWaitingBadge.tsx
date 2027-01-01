import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { useOutreachCounts } from '@shared/hooks/useOutreach';
import { attentionTitle } from '@shared/utils/outreachView';
import { useApp } from '../context/AppContext';
import { useOutreachRevision } from '../hooks/useOutreachRevision';
import { colors } from '../theme/colors';
import { api } from '../utils/api';

/** How many outreach drafts of the project need this person, in the drawer. */
export default function OutreachWaitingBadge({ project }: { project: any }) {
  const { projects, outreachChanges } = useApp();
  const revision = useOutreachRevision(projects, outreachChanges);
  const counts = useOutreachCounts(api.getOutreachCounts, project, revision);
  const { needsAttention } = counts;
  if (needsAttention === 0) return null;
  return (
    <View
      style={styles.badge}
      testID="outreach-waiting-badge"
      accessibilityLabel={attentionTitle(counts)}
    >
      <Text style={styles.text}>{needsAttention > 99 ? '99+' : needsAttention}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  badge: {
    marginLeft: 'auto',
    minWidth: 18,
    height: 18,
    borderRadius: 9,
    paddingHorizontal: 4,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.amber400,
  },
  text: { color: colors.white, fontSize: 10, fontWeight: '700' },
});

import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { useOutreachWaiting } from '@shared/hooks/useOutreach';
import { waitingTitle } from '@shared/utils/outreachView';
import { useApp } from '../context/AppContext';
import { useOutreachRevision } from '../hooks/useOutreachRevision';
import { colors } from '../theme/colors';
import { api } from '../utils/api';

/** How many outreach drafts of the project wait for an answer, in the drawer. */
export default function OutreachWaitingBadge({ project }: { project: any }) {
  const { projects, outreachChanges } = useApp();
  const revision = useOutreachRevision(projects, outreachChanges);
  const waiting = useOutreachWaiting(api.getOutreachWaiting, project, revision);
  if (waiting === 0) return null;
  return (
    <View
      style={styles.badge}
      testID="outreach-waiting-badge"
      accessibilityLabel={waitingTitle(waiting)}
    >
      <Text style={styles.text}>{waiting > 99 ? '99+' : waiting}</Text>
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

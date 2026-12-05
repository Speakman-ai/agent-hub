import React, { useEffect, useState } from 'react';
import { View, Text, TouchableOpacity, StyleSheet } from 'react-native';
import { api } from '../utils/api';
import { colors } from '../theme/colors';
import {
  buildPullIntentView,
  type PullIntentRecord,
  type PullIntentView,
} from '@shared/utils/pullIntentView';

/**
 * What the agent behind a native PR was asked to do, shown above the diff.
 * Mirrors the web PullIntentPanel. Renders nothing when the PR has no session.
 */
export function PullIntentCard({
  projectId,
  prNumber,
  onOpenSession,
}: {
  projectId: string | null | undefined;
  prNumber: number | null | undefined;
  onOpenSession?: (agentId: string, sessionId: string) => void;
}) {
  const [view, setView] = useState<PullIntentView | null>(null);
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    setView(null);
    setExpanded(false);
    if (!projectId || !prNumber) return;
    let cancelled = false;
    api
      .getPullIntent(projectId, prNumber)
      .then((res: { intent?: PullIntentRecord | null } | null) => {
        if (!cancelled) setView(res?.intent ? buildPullIntentView(res.intent) : null);
      })
      .catch(() => {
        if (!cancelled) setView(null);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, prNumber]);

  if (!view) return null;
  const text = expanded ? view.prompt : view.preview;

  return (
    <View style={styles.card} testID="pr-intent-card">
      <View style={styles.header}>
        <Text style={styles.title}>Intent</Text>
        {onOpenSession ? (
          <TouchableOpacity
            onPress={() => onOpenSession(view.agentId, view.sessionId)}
            accessibilityRole="button"
            testID="pr-intent-open-session"
          >
            <Text style={styles.link}>Open session</Text>
          </TouchableOpacity>
        ) : null}
      </View>
      <Text style={styles.heading}>{view.heading}</Text>
      {text ? (
        <Text style={styles.prompt} testID="pr-intent-prompt" selectable>
          {text}
        </Text>
      ) : null}
      {view.collapsible ? (
        <TouchableOpacity
          onPress={() => setExpanded((v) => !v)}
          accessibilityRole="button"
          testID="pr-intent-toggle"
        >
          <Text style={styles.link}>{expanded ? 'Show less' : 'Show full prompt'}</Text>
        </TouchableOpacity>
      ) : null}
      {view.footnote ? <Text style={styles.footnote}>{view.footnote}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.gray900,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: colors.gray800,
    marginBottom: 10,
    padding: 12,
    gap: 6,
  },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  title: { color: colors.gray200, fontSize: 14, fontWeight: '600' },
  heading: { color: colors.gray400, fontSize: 12 },
  prompt: {
    color: colors.gray200,
    fontSize: 13,
    backgroundColor: colors.gray950,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: colors.gray800,
    padding: 8,
  },
  link: { color: colors.blue400, fontSize: 12 },
  footnote: { color: colors.gray500, fontSize: 12 },
});

/**
 * Move the session between Cloud and one of the owner's computers, like the
 * web header's Move control. A desktop-run session offers Cloud; a Hub
 * session lists the owner's connected computers with this project linked.
 */
import React, { useState } from 'react';
import { ActivityIndicator, Alert, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import {
  NO_MOVE_MACHINE_HINT,
  sessionMoveBlock,
  sessionMoveBody,
  sessionMoveTargets,
  type SessionMoveSession,
  type SessionMoveTarget,
} from '@shared/utils/sessionMove';
import { isDesktopRunSession } from '@shared/utils/desktopRunSession';
import type { SectionRunner } from '@shared/utils/sessionRunSections';
import { api } from '../utils/api';
import { colors } from '../theme/colors';

const MOVE_HINT = 'Only committed changes move. The transcript, cards and Finalize stay with it.';

type Props = {
  session: (SessionMoveSession & { id?: string | null }) | null | undefined;
  projectId: string | null | undefined;
  currentUserId: string | null;
  /** Overrides for tests. */
  loadRunners?: (projectId: string) => Promise<{ runners: SectionRunner[] }>;
  move?: typeof api.moveSession;
};

export function SessionMoveAction({
  session,
  projectId,
  currentUserId,
  loadRunners = (id) => api.getProjectDesktopRunners(id),
  move = api.moveSession,
}: Props) {
  const [busy, setBusy] = useState(false);
  // The computers to pick from, listed inline: Android's Alert shows at most
  // three buttons, so it cannot list every computer plus Cancel.
  const [targets, setTargets] = useState<SessionMoveTarget[] | null>(null);
  const sessionId = session?.id ?? null;
  if (!sessionId || sessionMoveBlock(session, currentUserId)) return null;
  const onMachine = isDesktopRunSession(session);

  const go = async (target: SessionMoveTarget) => {
    setTargets(null);
    setBusy(true);
    try {
      await move(sessionId, sessionMoveBody(target));
    } catch (err) {
      Alert.alert('Move failed', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const onPress = async () => {
    if (onMachine) {
      Alert.alert('Move to Cloud', `Run this session on the Hub instead. ${MOVE_HINT}`, [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Move to Cloud',
          onPress: () => void go({ kind: 'cloud', label: 'Move to Cloud' }),
        },
      ]);
      return;
    }
    if (!projectId) return;
    setBusy(true);
    let runners: SectionRunner[] = [];
    try {
      runners = (await loadRunners(projectId)).runners ?? [];
    } catch (err) {
      setBusy(false);
      Alert.alert('Move to computer', err instanceof Error ? err.message : String(err));
      return;
    }
    setBusy(false);
    const found = sessionMoveTargets(session, { viewerUserId: currentUserId, runners });
    if (found.length === 0) {
      Alert.alert('Move to computer', NO_MOVE_MACHINE_HINT);
      return;
    }
    setTargets(found);
  };

  return (
    <View style={styles.row}>
      <TouchableOpacity
        testID={onMachine ? 'session-move-to-cloud' : 'session-move-to-computer'}
        accessibilityRole="button"
        style={styles.button}
        disabled={busy}
        onPress={() => (targets ? setTargets(null) : void onPress())}
      >
        {busy ? <ActivityIndicator size="small" color={colors.gray300} /> : null}
        <Text style={styles.text}>{onMachine ? 'Move to Cloud' : 'Move to computer'}</Text>
      </TouchableOpacity>
      {targets ? (
        <View style={styles.picker} testID="session-move-picker">
          <Text
            style={styles.hint}
          >{`Run this session on one of your computers. ${MOVE_HINT}`}</Text>
          {targets.map((t) => (
            <TouchableOpacity
              key={t.kind === 'machine' ? t.machineId : 'cloud'}
              testID={`session-move-target-${t.kind === 'machine' ? t.machineId : 'cloud'}`}
              accessibilityRole="button"
              style={styles.option}
              onPress={() => void go(t)}
            >
              <Text style={styles.optionText}>{t.label}</Text>
            </TouchableOpacity>
          ))}
          <TouchableOpacity
            testID="session-move-cancel"
            accessibilityRole="button"
            style={styles.option}
            onPress={() => setTargets(null)}
          >
            <Text style={styles.text}>Cancel</Text>
          </TouchableOpacity>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { paddingHorizontal: 12, paddingBottom: 4, alignItems: 'flex-start' },
  picker: {
    alignSelf: 'stretch',
    marginTop: 6,
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 6,
    backgroundColor: colors.gray900,
  },
  hint: { color: colors.gray400, fontSize: 12, padding: 8 },
  option: {
    paddingHorizontal: 10,
    paddingVertical: 10,
    borderTopWidth: 1,
    borderTopColor: colors.gray800,
  },
  optionText: { color: colors.gray100, fontSize: 14 },
  button: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  text: { color: colors.gray300, fontSize: 12 },
});

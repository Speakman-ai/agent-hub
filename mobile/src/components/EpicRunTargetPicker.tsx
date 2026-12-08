import React, { useEffect, useRef, useState } from 'react';
import { View, Text, TouchableOpacity, StyleSheet } from 'react-native';
import { runTargetMachineOptionLabel } from '@shared/utils/epicRunTarget';
import { subscribeDesktopRunnerStatus } from '@shared/utils/desktopRunSession';
import { api } from '../utils/api';
import { colors } from '../theme/colors';

const CLOUD = 'cloud';
const OTHER_PERSON = '__other_person__';

/**
 * Where the epic's worker sessions run: Cloud or one of the signed-in
 * person's desktop machines. Mirrors web EpicRunTargetSection: hidden for a
 * cloud epic when the person has no machine, machines disabled for anyone
 * other than the person who started the epic.
 */
export default function EpicRunTargetPicker({ projectId, epic }: { projectId: string; epic: any }) {
  // Each piece of state names the epic it belongs to, so after switching
  // epics nothing from the previous one renders or drives the picker.
  const [loaded, setLoaded] = useState<{ key: string; view: any } | null>(null);
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [failure, setFailure] = useState<{ key: string; message: string } | null>(null);
  // Bumped when one of the person's machines connects or disconnects, so the
  // machine choices follow the desktop app without a remount.
  const [runnerTick, setRunnerTick] = useState(0);
  const epicId = epic?.id;
  const storedMachine = epic?.run_target_machine_id ?? null;
  const storedWait = epic?.run_target_wait ?? null;
  // Cloud and another person's machine both arrive with no machine id.
  const storedOtherPerson = !!epic?.run_target_other_person;

  // Only the newest refresh may apply; a save that lands bumps this so a
  // refresh still in flight cannot overwrite the saved target.
  const refreshGen = useRef(0);
  const currentKey = `${projectId}/${epicId}`;
  // The epic on screen now, read by a save when its response lands.
  const epicKey = useRef(currentKey);
  epicKey.current = currentKey;

  useEffect(() => subscribeDesktopRunnerStatus(() => setRunnerTick((n) => n + 1)), []);

  useEffect(() => {
    const gen = ++refreshGen.current;
    if (!projectId || !epicId || typeof api.getEpicRunTarget !== 'function') return undefined;
    const key = `${projectId}/${epicId}`;
    api
      .getEpicRunTarget(projectId, epicId)
      .then((data: any) => {
        if (gen === refreshGen.current) setLoaded({ key, view: data });
      })
      .catch(() => {
        if (gen === refreshGen.current) setLoaded(null);
      });
    return undefined;
  }, [projectId, epicId, storedMachine, storedWait, storedOtherPerson, runnerTick]);

  const view = loaded?.key === currentKey ? loaded.view : null;
  const saving = savingKey === currentKey;
  const error = failure?.key === currentKey ? failure.message : null;
  if (!view) return null;
  const machines: any[] = Array.isArray(view.machines) ? view.machines : [];
  const target = view.target ?? { kind: CLOUD };
  if (target.kind !== 'desktop' && machines.length === 0) return null;
  // Another person's machine comes without an id; it can only be shown.
  const value = target.kind === 'desktop' ? target.machineId || OTHER_PERSON : CLOUD;
  const options = [
    { id: CLOUD, label: 'Cloud', enabled: true },
    ...(target.kind === 'desktop' && !machines.some((m) => m.machineId === value)
      ? [{ id: value, label: target.machineName || target.machineId, enabled: true }]
      : []),
    ...machines.map((m) => ({
      id: m.machineId,
      label: runTargetMachineOptionLabel(m),
      enabled: !!view.canSetMachine,
    })),
  ];

  const choose = async (next: string) => {
    if (next === value || saving) return;
    const key = currentKey;
    setSavingKey(key);
    setFailure(null);
    try {
      const updated = await api.setEpicRunTarget(
        projectId,
        epicId,
        next === CLOUD ? { kind: 'cloud' } : { kind: 'desktop', machineId: next },
      );
      if (key !== epicKey.current) return;
      refreshGen.current++;
      setLoaded({ key, view: updated });
    } catch (err: any) {
      setFailure({ key, message: err?.message || 'Could not change where workers run.' });
    } finally {
      setSavingKey((k) => (k === key ? null : k));
    }
  };

  return (
    <View style={styles.card} testID="epic-run-target">
      <Text style={styles.title}>Workers run on</Text>
      <Text style={styles.hint}>
        Applies to cards started from now on. Running workers stay where they are.
      </Text>
      <View style={styles.row}>
        {options.map((o) => (
          <TouchableOpacity
            key={o.id}
            testID={`epic-run-target-${o.id}`}
            disabled={!o.enabled || saving}
            onPress={() => void choose(o.id)}
            style={[
              styles.pill,
              o.id === value && styles.pillActive,
              (!o.enabled || saving) && { opacity: 0.5 },
            ]}
          >
            <Text style={[styles.pillText, o.id === value && styles.pillTextActive]}>
              {o.label}
            </Text>
          </TouchableOpacity>
        ))}
      </View>
      {!view.canSetMachine && machines.length > 0 ? (
        <Text style={styles.hint}>
          Only the person who started this epic can run its workers on their machine.
        </Text>
      ) : null}
      {view.wait ? <Text style={styles.wait}>{view.wait}</Text> : null}
      {error ? <Text style={styles.error}>{error}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.gray900,
    borderRadius: 10,
    padding: 12,
    marginTop: 12,
  },
  title: { fontSize: 13, fontWeight: '600', color: colors.gray200 },
  hint: { fontSize: 11, color: colors.gray500, marginTop: 4 },
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 8 },
  pill: {
    paddingVertical: 6,
    paddingHorizontal: 10,
    borderRadius: 14,
    backgroundColor: colors.gray800,
  },
  pillActive: { backgroundColor: colors.indigo500 },
  pillText: { fontSize: 12, color: colors.gray300 },
  pillTextActive: { color: '#FFFFFF', fontWeight: '600' },
  wait: { fontSize: 12, color: colors.amber400, marginTop: 8 },
  error: { fontSize: 12, color: colors.red400, marginTop: 8 },
});

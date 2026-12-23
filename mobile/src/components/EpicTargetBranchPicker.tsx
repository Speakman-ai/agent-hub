import React, { useEffect, useRef, useState } from 'react';
import { View, Text, TextInput, TouchableOpacity, StyleSheet } from 'react-native';
import { api } from '../utils/api';
import { colors } from '../theme/colors';

const DEFAULT = '';

/** Cards of the epic whose worker session is running (In Progress with a session). */
export function epicCardsInFlight(epicId: string, cards: any[], columns: any[]): number {
  const inProgress = new Set(
    (columns || [])
      .filter(
        (c: any) =>
          String(c?.name || '')
            .trim()
            .toLowerCase() === 'in progress',
      )
      .map((c: any) => c.id),
  );
  return (cards || []).filter(
    (c: any) => c?.epic_id === epicId && c?.session_id && inProgress.has(c.column_id),
  ).length;
}

/**
 * The epic's target branch (`pr_base_branch`): new workers branch from it and
 * open their PRs against it. Mirrors web EpicTargetBranchSection. The `epic`
 * prop follows the board refresh, so edits elsewhere show without a reload.
 */
export default function EpicTargetBranchPicker({
  projectId,
  epic,
  cards = [],
  columns = [],
  onChanged,
}: {
  projectId: string;
  epic: any;
  cards?: any[];
  columns?: any[];
  onChanged?: (updated: any) => void;
}) {
  const epicId = epic?.id;
  const currentKey = `${projectId}/${epicId}`;
  const epicKey = useRef(currentKey);
  epicKey.current = currentKey;
  const [loaded, setLoaded] = useState<{ projectId: string; branches: any[] } | null>(null);
  const [pending, setPending] = useState<{ key: string; value: string } | null>(null);
  const [failure, setFailure] = useState<{ key: string; message: string } | null>(null);
  // The request in flight, apart from what is shown: a save that succeeds
  // re-enables the picker even if the board refresh after it never arrives.
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [creator, setCreator] = useState<{ key: string; name: string } | null>(null);
  const [creatingKey, setCreatingKey] = useState<string | null>(null);
  const loadGen = useRef(0);

  useEffect(() => {
    const gen = ++loadGen.current;
    if (!projectId || typeof api.getProjectBranches !== 'function') return;
    api
      .getProjectBranches(projectId)
      .then((res: any) => {
        if (gen === loadGen.current) {
          setLoaded({ projectId, branches: Array.isArray(res?.branches) ? res.branches : [] });
        }
      })
      .catch(() => {
        if (gen === loadGen.current) setLoaded(null);
      });
  }, [projectId]);

  const stored = String(epic?.pr_base_branch || '').trim();
  useEffect(() => {
    setPending(null);
  }, [stored, currentKey]);

  if (!epicId) return null;
  const branches = loaded?.projectId === projectId ? loaded.branches : [];
  const defaultBranch = branches.find((b: any) => b?.isDefault)?.name || null;
  const optimistic = pending?.key === currentKey ? pending.value : null;
  const value = optimistic ?? stored;
  const saving = savingKey === currentKey;
  const creating = creatingKey === currentKey;
  const busy = saving || creating;
  const draft = creator?.key === currentKey ? creator.name : null;
  const error = failure?.key === currentKey ? failure.message : null;
  const inFlight = epicCardsInFlight(epicId, cards, columns);
  const names: string[] = branches
    .map((b: any) => String(b?.name || ''))
    .filter((n: string) => n && n !== defaultBranch);
  if (value && value !== defaultBranch && !names.includes(value)) names.unshift(value);
  const options = [
    { id: DEFAULT, label: defaultBranch ? `${defaultBranch} (default)` : 'Default branch' },
    ...names.map((n) => ({ id: n, label: n })),
  ];
  const selected = value === defaultBranch ? DEFAULT : value;

  const choose = async (next: string) => {
    if (next === selected || saving) return;
    const key = currentKey;
    setPending({ key, value: next });
    setFailure(null);
    setSavingKey(key);
    try {
      const updated = await api.updateEpic(projectId, epicId, { prBaseBranch: next || null });
      if (key !== epicKey.current) return;
      // Show what the server saved until the refreshed epic arrives.
      setPending({ key, value: String(updated?.pr_base_branch ?? next ?? '').trim() });
      onChanged?.(updated);
    } catch (err: any) {
      if (key !== epicKey.current) return;
      setPending((p) => (p?.key === key ? null : p));
      setFailure({ key, message: err?.message || 'Could not change the target branch.' });
    } finally {
      setSavingKey((k) => (k === key ? null : k));
    }
  };

  const closeCreator = () => {
    setCreator(null);
    setFailure(null);
  };

  const createBranch = async () => {
    const name = draft?.trim();
    if (!name || busy) return;
    const key = currentKey;
    setFailure(null);
    setCreatingKey(key);
    try {
      await api.createProjectBranch(projectId, name);
      setLoaded((prev) =>
        prev && prev.projectId === projectId && !prev.branches.some((b: any) => b?.name === name)
          ? { projectId, branches: [...prev.branches, { name, isDefault: false }] }
          : prev,
      );
      setCreator((c) => (c?.key === key ? null : c));
      // The person may have moved to another epic while the branch was made.
      if (key === epicKey.current) await choose(name);
    } catch (err: any) {
      if (key !== epicKey.current) return;
      setFailure({ key, message: err?.message || 'Could not create the branch.' });
    } finally {
      setCreatingKey((k) => (k === key ? null : k));
    }
  };

  return (
    <View style={styles.card} testID="epic-target-branch">
      <Text style={styles.title}>Target branch</Text>
      <Text style={styles.hint}>
        New workers branch from it and open their pull requests against it.
      </Text>
      <View style={styles.row}>
        {options.map((o) => (
          <TouchableOpacity
            key={o.id || 'default'}
            testID={`epic-target-branch-${o.id || 'default'}`}
            disabled={busy}
            onPress={() => void choose(o.id)}
            style={[styles.pill, o.id === selected && styles.pillActive, busy && { opacity: 0.5 }]}
          >
            <Text style={[styles.pillText, o.id === selected && styles.pillTextActive]}>
              {o.label}
            </Text>
          </TouchableOpacity>
        ))}
        {draft === null ? (
          <TouchableOpacity
            testID="epic-target-branch-create"
            disabled={busy}
            onPress={() => setCreator({ key: currentKey, name: '' })}
            style={[styles.pill, styles.pillOutline, busy && { opacity: 0.5 }]}
          >
            <Text style={styles.pillText}>+ Create branch</Text>
          </TouchableOpacity>
        ) : null}
      </View>
      {draft !== null ? (
        <View>
          <View style={styles.row}>
            <TextInput
              testID="epic-target-branch-name"
              accessibilityLabel="New branch name"
              autoFocus
              autoCapitalize="none"
              autoCorrect={false}
              placeholder="feature/my-epic"
              placeholderTextColor={colors.gray500}
              value={draft}
              editable={!creating}
              onChangeText={(name) => setCreator({ key: currentKey, name })}
              onSubmitEditing={() => void createBranch()}
              style={styles.input}
            />
            <TouchableOpacity
              testID="epic-target-branch-create-submit"
              disabled={busy || !draft.trim()}
              onPress={() => void createBranch()}
              style={[styles.pill, styles.pillActive, (busy || !draft.trim()) && { opacity: 0.5 }]}
            >
              <Text style={styles.pillTextActive}>{creating ? 'Creating…' : 'Create'}</Text>
            </TouchableOpacity>
            <TouchableOpacity
              disabled={creating}
              onPress={closeCreator}
              style={[styles.pill, creating && { opacity: 0.5 }]}
            >
              <Text style={styles.pillText}>Cancel</Text>
            </TouchableOpacity>
          </View>
          <Text style={styles.hint}>
            Created from the remote&apos;s default branch and set as this epic&apos;s target.
          </Text>
        </View>
      ) : null}
      {inFlight > 0 ? (
        <Text style={styles.wait} testID="epic-target-branch-in-flight">
          {inFlight === 1 ? '1 card is' : `${inFlight} cards are`} running. Changing the target
          branch only applies to workers started from now on; running sessions keep their current
          base.
        </Text>
      ) : null}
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
  pillOutline: { backgroundColor: 'transparent', borderWidth: 1, borderColor: colors.gray700 },
  input: {
    flexGrow: 1,
    minWidth: 160,
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 6,
    fontSize: 12,
    color: colors.gray100,
  },
  pillText: { fontSize: 12, color: colors.gray300 },
  pillTextActive: { fontSize: 12, color: '#FFFFFF', fontWeight: '600' },
  wait: { fontSize: 12, color: colors.amber400, marginTop: 8 },
  error: { fontSize: 12, color: colors.red400, marginTop: 8 },
});

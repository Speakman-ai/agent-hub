/**
 * The branch to review against, on mobile: the repository's branches as the
 * machine with the code lists them, searchable, the default marked and the
 * remembered and recent choices first. Picking one starts a review against
 * it; Use project default starts one against the default and forgets the
 * remembered branch. A typed name that is not listed can still be picked;
 * the Hub refuses it when it does not exist.
 */
import React, { useEffect, useState } from 'react';
import { FlatList, Modal, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import {
  reviewBranchNameProblem,
  reviewBranchWhere,
  type OnDemandReviewBranches,
  type ReviewBranchOption,
} from '@shared/utils/onDemandReview';
import { api } from '../utils/api';
import { colors } from '../theme/colors';

const SEARCH_DELAY_MS = 250;

function where(b: ReviewBranchOption): string {
  return reviewBranchWhere(b);
}

export function OnDemandReviewBranchPicker({
  sessionId,
  visible,
  baseChoice,
  onPick,
  onClose,
}: {
  sessionId: string;
  visible: boolean;
  baseChoice: string | null;
  /** A branch name, or null for the project default. */
  onPick: (baseBranch: string | null) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState('');
  const [data, setData] = useState<OnDemandReviewBranches | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    if (!visible) return undefined;
    let live = true;
    const load = () => {
      api.listOnDemandReviewBranches(sessionId, query).then(
        (res) => {
          if (!live) return;
          setData(res);
          setError(null);
        },
        (err: unknown) => {
          if (live) setError(err instanceof Error ? err.message : String(err));
        },
      );
    };
    const timer = query ? setTimeout(load, SEARCH_DELAY_MS) : null;
    if (!query) load();
    return () => {
      live = false;
      if (timer) clearTimeout(timer);
    };
  }, [sessionId, query, visible]);

  const typed = query.trim();
  const branches = data?.branches ?? [];
  const pickTyped = () => {
    const p = reviewBranchNameProblem(typed);
    if (p) setProblem(p);
    else onPick(typed);
  };

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <View style={styles.backdrop}>
        <View style={styles.sheet} testID="on-demand-review-branch-picker">
          <Text style={styles.title}>Review against</Text>
          <TextInput
            testID="on-demand-review-branch-search"
            value={query}
            onChangeText={(t) => {
              setQuery(t);
              setProblem(null);
            }}
            onSubmitEditing={pickTyped}
            placeholder="Search or type a branch"
            placeholderTextColor={colors.gray500}
            autoCapitalize="none"
            autoCorrect={false}
            style={styles.input}
          />
          {problem ? <Text style={styles.error}>{problem}</Text> : null}
          {error ? <Text style={styles.error}>{error}</Text> : null}
          {data && !data.supported && data.message ? (
            <Text style={styles.note}>{data.message}</Text>
          ) : null}
          {baseChoice ? (
            <TouchableOpacity
              testID="on-demand-review-use-default"
              accessibilityRole="button"
              onPress={() => onPick(null)}
              style={styles.row}
            >
              <Text style={styles.action}>
                Use project default{data?.defaultBranch ? ` (${data.defaultBranch})` : ''}
              </Text>
            </TouchableOpacity>
          ) : null}
          <FlatList
            data={branches}
            keyExtractor={(b) => b.name}
            style={styles.list}
            keyboardShouldPersistTaps="handled"
            renderItem={({ item: b }) => (
              <TouchableOpacity
                testID="on-demand-review-branch"
                accessibilityRole="button"
                onPress={() => onPick(b.isDefault ? null : b.name)}
                style={styles.row}
              >
                <Text style={styles.name} numberOfLines={1}>
                  {b.name}
                </Text>
                <Text style={styles.tag}>
                  {[
                    b.isDefault ? 'default' : null,
                    b.remembered ? 'last used' : b.recent ? 'recent' : null,
                    where(b) || null,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </Text>
              </TouchableOpacity>
            )}
          />
          {typed && !branches.some((b) => b.name === typed) ? (
            <TouchableOpacity
              testID="on-demand-review-branch-typed"
              accessibilityRole="button"
              onPress={pickTyped}
              style={styles.row}
            >
              <Text style={styles.action}>Review against {typed}</Text>
            </TouchableOpacity>
          ) : null}
          <TouchableOpacity accessibilityRole="button" onPress={onClose} style={styles.close}>
            <Text style={styles.note}>Close</Text>
          </TouchableOpacity>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.6)',
    justifyContent: 'center',
    padding: 20,
  },
  sheet: {
    backgroundColor: colors.gray900,
    borderColor: colors.gray800,
    borderWidth: 1,
    borderRadius: 12,
    padding: 12,
    maxHeight: '80%',
  },
  title: { color: colors.gray200, fontSize: 14, fontWeight: '600', marginBottom: 8 },
  input: {
    borderWidth: 1,
    borderColor: colors.gray700,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 6,
    color: colors.gray200,
    backgroundColor: colors.gray950,
    fontSize: 13,
  },
  list: { marginTop: 6 },
  row: { paddingVertical: 8, borderBottomWidth: 1, borderBottomColor: colors.gray800 },
  name: { color: colors.gray200, fontSize: 13 },
  tag: { color: colors.gray500, fontSize: 11, marginTop: 1 },
  action: { color: colors.sky300, fontSize: 13 },
  note: { color: colors.gray400, fontSize: 12, marginTop: 6 },
  error: { color: colors.red400, fontSize: 12, marginTop: 6 },
  close: { alignItems: 'center', marginTop: 8 },
});

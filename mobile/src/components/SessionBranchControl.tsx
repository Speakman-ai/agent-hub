/**
 * The session's working branch on mobile: the checked-out branch with
 * ahead/behind counts, and a list to switch the worktree to another local or
 * remote branch. Same rules and endpoints as the web Branch picker; the server
 * refuses a switch over uncommitted changes or onto a branch another session
 * holds, and that message is shown here.
 */
import React, { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { api } from '../utils/api';
import { colors } from '../theme/colors';
import { isDesktopRunSession } from '@shared/utils/desktopRunSession';
import AppIcon from './AppIcon';
import {
  describeCheckout,
  switchableBranches,
  syncLabel,
  type RemoteBranch,
  type SessionBranchStatus,
} from '@shared/utils/sessionBranch';

export default function SessionBranchControl({
  session,
  projectId,
  onError,
  turnActive = false,
  summaryOnly = false,
}: {
  session: any;
  projectId: string;
  onError?: (message: string) => void;
  /** True while the agent runs a turn; the status refreshes when it flips. */
  turnActive?: boolean;
  /**
   * Header summary: branch, ahead/behind and the branch Finalize ships, with
   * no switching (that lives in the Actions sheet).
   */
  summaryOnly?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<SessionBranchStatus | null>(null);
  const [remote, setRemote] = useState<RemoteBranch[]>([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState<string | null>(null);

  const sessionId = session?.id;
  const provisioned = !!session?.worktree_path;
  const current = session?.worktree_branch || null;

  useEffect(() => {
    if (!provisioned || !sessionId) return;
    let cancelled = false;
    api
      .getSessionGitBranch(sessionId)
      .then((res: any) => {
        if (!cancelled) setStatus(res ?? null);
      })
      .catch(() => {
        if (!cancelled) setStatus(null);
      });
    return () => {
      cancelled = true;
    };
  }, [provisioned, sessionId, current, open, turnActive]);

  const toggle = useCallback(async () => {
    const next = !open;
    setOpen(next);
    if (!next) return;
    setLoading(true);
    try {
      const res: any = await api.getProjectBranches(projectId);
      setRemote(Array.isArray(res?.branches) ? res.branches : []);
    } catch (err: any) {
      onError?.(err?.message || 'Failed to load branches');
    } finally {
      setLoading(false);
    }
  }, [open, projectId, onError]);

  const choose = useCallback(
    async (name: string) => {
      setSaving(name);
      try {
        await api.setSessionWorktreeBranch(sessionId, name);
        setOpen(false);
      } catch (err: any) {
        onError?.(err?.message || 'Failed to switch branch');
      } finally {
        setSaving(null);
      }
    },
    [sessionId, onError],
  );

  // Desktop-run worktrees live on their machine; the Hub cannot switch them.
  if (!provisioned || !sessionId || isDesktopRunSession(session)) return null;

  // Name the worktree's actual checkout; show the followed branch Finalize
  // ships separately when the two differ.
  const checkout = describeCheckout(status, current);
  const sync = syncLabel(status);
  const options = switchableBranches({
    remote,
    local: status?.localBranches ?? [],
    current: checkout.checkedOut,
    target: session?.pr_base_branch || null,
  });

  return (
    <View>
      <TouchableOpacity
        testID={summaryOnly ? 'session-branch-summary' : 'session-branch-control'}
        disabled={summaryOnly}
        accessibilityRole="button"
        accessibilityState={summaryOnly ? undefined : { expanded: open }}
        accessibilityLabel={`Branch ${checkout.label}`}
        onPress={toggle}
        style={styles.row}
      >
        <AppIcon name="git-branch-outline" size={14} color={colors.gray300} />
        <Text style={styles.label} numberOfLines={1}>
          {checkout.label}
        </Text>
        {sync ? (
          <Text testID="session-branch-sync" style={styles.sync}>
            {sync}
          </Text>
        ) : null}
        {checkout.shipping ? (
          <Text testID="session-branch-shipping" style={styles.shipping} numberOfLines={1}>
            ships {checkout.shipping}
          </Text>
        ) : null}
      </TouchableOpacity>
      {open && !summaryOnly ? (
        <View testID="session-branch-list" style={styles.list}>
          <Text style={styles.heading}>Switch session to</Text>
          {loading ? <ActivityIndicator size="small" color={colors.gray400} /> : null}
          {!loading && options.length === 0 ? (
            <Text style={styles.empty}>No other branches.</Text>
          ) : null}
          {options.map((b) => (
            <TouchableOpacity
              key={b.name}
              testID={`session-branch-option-${b.name}`}
              accessibilityRole="button"
              disabled={!!saving}
              onPress={() => choose(b.name)}
              style={styles.option}
            >
              <Text style={styles.optionText} numberOfLines={1}>
                {b.name}
              </Text>
              {b.local ? <Text style={styles.meta}>local</Text> : null}
              {saving === b.name ? <ActivityIndicator size="small" color={colors.gray400} /> : null}
            </TouchableOpacity>
          ))}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingVertical: 8,
    paddingHorizontal: 10,
  },
  label: { color: colors.gray200, fontSize: 13, flexShrink: 1 },
  sync: { color: colors.gray400, fontSize: 12 },
  shipping: { color: colors.amber400, fontSize: 12, flexShrink: 1 },
  list: { paddingHorizontal: 10, paddingBottom: 6 },
  heading: {
    color: colors.gray500,
    fontSize: 11,
    textTransform: 'uppercase',
    letterSpacing: 0.5,
    paddingVertical: 4,
  },
  empty: { color: colors.gray500, fontSize: 12, paddingVertical: 4 },
  option: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingVertical: 7 },
  optionText: { color: colors.gray200, fontSize: 13, flexShrink: 1 },
  meta: { color: colors.gray500, fontSize: 11 },
});

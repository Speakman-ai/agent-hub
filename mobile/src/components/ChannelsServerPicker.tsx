/**
 * Server chip for the Channels header: shows the active saved server and
 * switches to another one in two taps. Hidden when only one server is saved.
 */
import React, { useState } from 'react';
import {
  View,
  Text,
  Pressable,
  Modal,
  ScrollView,
  StyleSheet,
  useWindowDimensions,
} from 'react-native';
import { colors } from '../theme/colors';
import { getActiveOrg, getOrgs } from '../utils/orgs';

interface Props {
  /** AppContext.handleSwitchOrg: resolves once the connection points at the org. */
  onSwitchOrg: (orgId: string) => Promise<unknown> | unknown;
}

export function serverHost(url: string | null | undefined): string {
  if (!url) return '';
  return url.replace(/^[a-z]+:\/\//i, '').replace(/\/+$/, '');
}

/** Space the sheet leaves free: its top offset plus a bottom margin. */
const SHEET_TOP = 96;
const SHEET_BOTTOM_MARGIN = 24;
const SHEET_MIN_HEIGHT = 120;

export function sheetMaxHeight(windowHeight: number): number {
  return Math.max(SHEET_MIN_HEIGHT, windowHeight - SHEET_TOP - SHEET_BOTTOM_MARGIN);
}

export default function ChannelsServerPicker({ onSwitchOrg }: Props) {
  const { height: windowHeight } = useWindowDimensions();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const orgs: any[] = getOrgs()?.orgs ?? [];
  const active = getActiveOrg();
  if (orgs.length < 2 || !active) return null;

  const pick = async (orgId: string) => {
    if (busy) return;
    if (orgId === active.id) {
      setOpen(false);
      return;
    }
    setBusy(true);
    try {
      await onSwitchOrg(orgId);
    } finally {
      setBusy(false);
      setOpen(false);
    }
  };

  return (
    <>
      <Pressable
        testID="channels-server-chip"
        accessibilityRole="button"
        accessibilityLabel={`Server: ${active.name}. Change server`}
        onPress={() => setOpen(true)}
        style={styles.chip}
      >
        <View style={[styles.dot, { backgroundColor: active.color || colors.gray500 }]} />
        <Text style={styles.chipText} numberOfLines={1}>
          {active.name}
        </Text>
        <Text style={styles.caret}>{'▾'}</Text>
      </Pressable>
      <Modal visible={open} transparent animationType="fade" onRequestClose={() => setOpen(false)}>
        <View style={styles.scrim}>
          <Pressable
            testID="channels-server-scrim"
            accessibilityLabel="Close server picker"
            style={StyleSheet.absoluteFill}
            onPress={() => setOpen(false)}
          />
          <View
            testID="channels-server-list"
            style={[styles.sheet, { maxHeight: sheetMaxHeight(windowHeight) }]}
          >
            <Text style={styles.sheetTitle}>Server</Text>
            <ScrollView
              testID="channels-server-rows"
              style={styles.rows}
              keyboardShouldPersistTaps="handled"
            >
              {orgs.map((org) => {
                const selected = org.id === active.id;
                return (
                  <Pressable
                    key={org.id}
                    testID={`channels-server-${org.id}`}
                    accessibilityRole="button"
                    accessibilityState={{ selected, disabled: busy }}
                    disabled={busy}
                    onPress={() => void pick(org.id)}
                    style={[styles.row, selected && styles.rowSelected]}
                  >
                    <View style={[styles.dot, { backgroundColor: org.color || colors.gray500 }]} />
                    <View style={styles.rowText}>
                      <Text style={styles.rowName} numberOfLines={1}>
                        {org.name}
                      </Text>
                      {org.remoteUrl ? (
                        <Text style={styles.rowUrl} numberOfLines={1}>
                          {serverHost(org.remoteUrl)}
                        </Text>
                      ) : null}
                    </View>
                    {selected ? <Text style={styles.check}>{'✓'}</Text> : null}
                  </Pressable>
                );
              })}
            </ScrollView>
          </View>
        </View>
      </Modal>
    </>
  );
}

const styles = StyleSheet.create({
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    maxWidth: 130,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: colors.gray700,
  },
  chipText: { color: colors.gray200, fontSize: 12, fontWeight: '600', flexShrink: 1 },
  caret: { color: colors.gray500, fontSize: 10 },
  dot: { width: 8, height: 8, borderRadius: 4 },
  scrim: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.5)',
    justifyContent: 'flex-start',
    alignItems: 'flex-end',
    paddingTop: SHEET_TOP,
    paddingHorizontal: 12,
  },
  sheet: {
    width: 280,
    maxWidth: '100%',
    borderRadius: 14,
    backgroundColor: colors.gray900,
    padding: 8,
  },
  rows: { flexGrow: 0, flexShrink: 1 },
  sheetTitle: {
    color: colors.gray400,
    fontSize: 12,
    fontWeight: '600',
    paddingHorizontal: 8,
    paddingVertical: 6,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    borderRadius: 10,
    paddingHorizontal: 8,
    paddingVertical: 10,
  },
  rowSelected: { backgroundColor: colors.gray800 },
  rowText: { flex: 1, minWidth: 0 },
  rowName: { color: colors.gray100, fontSize: 14, fontWeight: '600' },
  rowUrl: { color: colors.gray500, fontSize: 11, marginTop: 1 },
  check: { color: colors.sky400, fontSize: 14, fontWeight: '700' },
});

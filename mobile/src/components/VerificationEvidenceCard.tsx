import React, { useEffect, useRef, useState } from 'react';
import { View, Text, TouchableOpacity, Image, Modal, StyleSheet } from 'react-native';
import { api } from '../utils/api';
import { getApiBaseUrl, getAuthHeaders } from '../utils/config';
import { colors } from '../theme/colors';
import {
  buildEvidenceView,
  EVIDENCE_PANEL_HINT,
  type EvidenceItem,
  type EvidenceItemState,
  type VerificationGateRecord,
} from '@shared/utils/verificationEvidenceView';

/**
 * What the dev agent proved in the preview, shown above the diff on the
 * session Changes screen and the native PR detail. Mirrors the web
 * VerificationEvidencePanel. Read-only.
 */

const STATE_COLOR: Record<EvidenceItemState, string> = {
  passed: colors.emerald300,
  failed: colors.red400,
  stale: colors.amber400,
  unverified: colors.amber400,
  unverifiable: colors.gray400,
};

const TONE_COLOR: Record<string, string> = {
  ok: colors.emerald300,
  bad: colors.red400,
  warn: colors.amber400,
  muted: colors.gray500,
};

/** Image source for an `/api/...` screenshot path, with the auth header RN Image can send. */
export function evidenceImageSource(apiPath: string) {
  const base = getApiBaseUrl();
  if (!base) return null;
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(getAuthHeaders())) if (typeof v === 'string') headers[k] = v;
  return { uri: `${base}${apiPath.replace(/^\/api(?=\/)/, '')}`, headers };
}

function EvidenceRow({ item, onOpen }: { item: EvidenceItem; onOpen: (uri: any) => void }) {
  const source = item.imageUrl ? evidenceImageSource(item.imageUrl) : null;
  const color = STATE_COLOR[item.state];
  return (
    <View style={styles.row} testID={`verification-evidence-item-${item.featureId}`}>
      <View style={styles.rowBody}>
        <View style={styles.rowHeader}>
          <Text style={styles.feature}>{item.featureName}</Text>
          <Text
            style={[styles.state, { color, borderColor: color }]}
            testID={`verification-evidence-state-${item.state}`}
          >
            {item.stateLabel}
          </Text>
        </View>
        {item.proof.map((p) => (
          <Text key={p} style={styles.proof}>
            {'•'} {p}
          </Text>
        ))}
        {item.note ? <Text style={styles.note}>{item.note}</Text> : null}
        {item.state === 'unverified' ? (
          <Text style={styles.unverifiedHint}>
            This feature changed and no one checked it in the preview.
          </Text>
        ) : null}
      </View>
      {source ? (
        <TouchableOpacity
          onPress={() => onOpen(source)}
          accessibilityLabel={`Open ${item.featureName} screenshot`}
          testID="verification-evidence-thumbnail"
        >
          <Image source={source} style={styles.thumb} resizeMode="cover" />
        </TouchableOpacity>
      ) : null}
    </View>
  );
}

export function VerificationEvidenceCard({
  gate,
}: {
  gate: VerificationGateRecord | null | undefined;
}) {
  const [full, setFull] = useState<any>(null);
  const view = buildEvidenceView(gate);
  if (!view) return null;
  return (
    <View style={styles.card} testID="verification-evidence-card">
      <View style={styles.header}>
        <Text style={styles.title} accessibilityHint={EVIDENCE_PANEL_HINT}>
          Verification evidence
        </Text>
        {view.items.length > 0 ? (
          <Text
            style={[styles.headline, { color: TONE_COLOR[view.tone] }]}
            testID="verification-evidence-headline"
          >
            {view.headline}
          </Text>
        ) : null}
      </View>
      {view.items.map((item) => (
        <EvidenceRow key={item.key} item={item} onOpen={setFull} />
      ))}
      {view.skipLine ? (
        <Text style={styles.muted} testID="verification-evidence-skip">
          {view.skipLine}
        </Text>
      ) : view.items.length === 0 ? (
        <Text style={styles.muted} testID="verification-evidence-empty">
          No verification evidence recorded.
        </Text>
      ) : null}
      <Modal
        visible={Boolean(full)}
        transparent
        animationType="fade"
        onRequestClose={() => setFull(null)}
      >
        <TouchableOpacity
          style={styles.fullBackdrop}
          activeOpacity={1}
          onPress={() => setFull(null)}
          accessibilityLabel="Close screenshot"
        >
          {full ? <Image source={full} style={styles.fullImage} resizeMode="contain" /> : null}
        </TouchableOpacity>
      </Modal>
    </View>
  );
}

/** Fetches a gate; a new `identity` clears the old one, a reload keeps it until replaced. */
function useGate(load: (() => Promise<any>) | null, identity: string, reloadKey: string) {
  const [gate, setGate] = useState<VerificationGateRecord | null>(null);
  const loadRef = useRef(load);
  loadRef.current = load;
  const identityRef = useRef(identity);
  useEffect(() => {
    const run = loadRef.current;
    if (identityRef.current !== identity || !run) setGate(null);
    identityRef.current = identity;
    if (!run) return;
    let cancelled = false;
    Promise.resolve()
      .then(run)
      .then((g) => {
        if (!cancelled) setGate(g ?? null);
      })
      .catch(() => {
        if (!cancelled) setGate(null);
      });
    return () => {
      cancelled = true;
    };
  }, [identity, reloadKey]);
  return gate;
}

export function SessionVerificationEvidenceCard({
  sessionId,
  reloadKey,
}: {
  sessionId: string | null | undefined;
  reloadKey?: unknown;
}) {
  const gate = useGate(
    sessionId ? () => api.getSessionVerification(sessionId) : null,
    String(sessionId ?? ''),
    String(reloadKey ?? ''),
  );
  return <VerificationEvidenceCard gate={gate} />;
}

/** Native PRs only; a PR with no Hub session renders nothing. */
export function PullVerificationEvidenceCard({
  projectId,
  prNumber,
  reloadKey,
}: {
  projectId: string | null | undefined;
  prNumber: number | null | undefined;
  reloadKey?: unknown;
}) {
  const gate = useGate(
    projectId && prNumber
      ? () => api.getPullVerification(projectId, prNumber).then((r: any) => r?.gate ?? null)
      : null,
    `${projectId}:${prNumber}`,
    String(reloadKey ?? ''),
  );
  return <VerificationEvidenceCard gate={gate} />;
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.gray900,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: colors.gray800,
    marginBottom: 10,
    overflow: 'hidden',
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: colors.gray800,
  },
  title: { fontSize: 13, fontWeight: '600', color: colors.gray200, flex: 1 },
  headline: { fontSize: 11 },
  row: {
    flexDirection: 'row',
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderBottomWidth: 1,
    borderBottomColor: colors.gray800,
  },
  rowBody: { flex: 1, minWidth: 0 },
  rowHeader: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 },
  feature: { fontSize: 13, fontWeight: '600', color: colors.gray100 },
  state: {
    fontSize: 10,
    fontWeight: '600',
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 6,
    paddingVertical: 1,
    overflow: 'hidden',
  },
  proof: { fontSize: 12, color: colors.gray300, marginTop: 3 },
  note: { fontSize: 12, color: colors.gray400, marginTop: 3 },
  unverifiedHint: { fontSize: 11, color: colors.amber400, marginTop: 3 },
  thumb: {
    width: 88,
    height: 60,
    borderRadius: 4,
    borderWidth: 1,
    borderColor: colors.gray700,
    backgroundColor: colors.gray800,
  },
  muted: { fontSize: 11, color: colors.gray500, paddingHorizontal: 12, paddingVertical: 8 },
  fullBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.9)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 16,
  },
  fullImage: { width: '100%', height: '100%' },
});

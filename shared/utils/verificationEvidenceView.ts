/**
 * Display model for a session's verification gate (`GET
 * /api/sessions/:id/verification` and the PR-scoped twin). Web and mobile
 * both render evidence above the diff from this, so the state rules live in
 * one place.
 */

export type EvidenceItemState = 'passed' | 'failed' | 'stale' | 'unverified';

export interface EvidenceRecord {
  id: string;
  featureId: string;
  featureName: string;
  proof: string[];
  result: 'pass' | 'fail';
  commitSha: string | null;
  note: string | null;
  artifactId: string | null;
  artifactUrl: string | null;
  createdAt: string;
}

export interface FeatureVerificationRecord {
  featureId: string;
  featureName: string;
  proof: string[];
  changedPaths: string[];
  state: 'missing' | 'stale' | 'failed' | 'passed';
  latest: EvidenceRecord | null;
}

export interface VerificationGateRecord {
  status: 'skipped' | 'needs_verification' | 'failed' | 'passed';
  skipReason: string | null;
  message: string;
  features: FeatureVerificationRecord[];
  evidence: EvidenceRecord[];
}

export interface EvidenceItem {
  key: string;
  featureId: string;
  featureName: string;
  state: EvidenceItemState;
  stateLabel: string;
  proof: string[];
  note: string | null;
  /** Relative API URL of the screenshot, fetched with auth by the caller. */
  imageUrl: string | null;
  capturedAt: string | null;
  commitSha: string | null;
}

export interface EvidenceView {
  items: EvidenceItem[];
  /** Why the gate was skipped, shown as one muted line. */
  skipLine: string | null;
  unverifiedCount: number;
  /** Short status for the panel header. */
  headline: string;
  tone: 'ok' | 'bad' | 'warn' | 'muted';
}

export const EVIDENCE_STATE_LABELS: Record<EvidenceItemState, string> = {
  passed: 'Passed',
  failed: 'Failed',
  stale: 'Stale: files changed since capture',
  unverified: 'Unverified',
};

const FEATURE_STATE: Record<FeatureVerificationRecord['state'], EvidenceItemState> = {
  missing: 'unverified',
  stale: 'stale',
  failed: 'failed',
  passed: 'passed',
};

function strings(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : [];
}

function item(
  featureId: string,
  featureName: string,
  state: EvidenceItemState,
  proof: string[],
  ev: EvidenceRecord | null,
): EvidenceItem {
  return {
    key: `${featureId}:${ev?.id ?? 'none'}`,
    featureId,
    featureName: featureName || featureId,
    state,
    stateLabel: EVIDENCE_STATE_LABELS[state],
    proof: proof.length > 0 ? proof : strings(ev?.proof),
    note: ev?.note ?? null,
    imageUrl: ev?.artifactUrl ?? null,
    capturedAt: ev?.createdAt ?? null,
    commitSha: ev?.commitSha ?? null,
  };
}

/** Newest record per feature; `evidence` arrives newest first. */
function newestPerFeature(evidence: EvidenceRecord[]): EvidenceRecord[] {
  const seen = new Set<string>();
  const out: EvidenceRecord[] = [];
  for (const ev of evidence) {
    if (!ev || seen.has(ev.featureId)) continue;
    seen.add(ev.featureId);
    out.push(ev);
  }
  return out;
}

/** Null when there is no gate to show. */
export function buildEvidenceView(
  gate: VerificationGateRecord | null | undefined,
): EvidenceView | null {
  if (!gate || typeof gate !== 'object') return null;
  const evidence = Array.isArray(gate.evidence) ? gate.evidence : [];
  let items: EvidenceItem[];
  let skipLine: string | null = null;

  if (gate.status === 'skipped') {
    // No changed-feature mapping to judge freshness against; show what was recorded.
    skipLine = gate.message || 'Verification skipped.';
    items = newestPerFeature(evidence).map((ev) =>
      item(ev.featureId, ev.featureName, ev.result === 'pass' ? 'passed' : 'failed', [], ev),
    );
  } else {
    items = (Array.isArray(gate.features) ? gate.features : []).map((f) =>
      item(
        f.featureId,
        f.featureName,
        FEATURE_STATE[f.state] ?? 'unverified',
        strings(f.proof),
        f.latest,
      ),
    );
  }

  const count = (s: EvidenceItemState) => items.filter((i) => i.state === s).length;
  const unverifiedCount = count('unverified');
  const failed = count('failed');
  const stale = count('stale');
  const passed = count('passed');

  let headline: string;
  let tone: EvidenceView['tone'];
  if (items.length === 0) {
    headline = 'No evidence';
    tone = 'muted';
  } else if (failed > 0) {
    headline = `${failed} failed`;
    tone = 'bad';
  } else if (unverifiedCount > 0) {
    headline =
      unverifiedCount === 1
        ? '1 changed feature unverified'
        : `${unverifiedCount} changed features unverified`;
    tone = 'warn';
  } else if (stale > 0) {
    headline = `${stale} stale`;
    tone = 'warn';
  } else {
    headline = `${passed} passed`;
    tone = 'ok';
  }

  return { items, skipLine, unverifiedCount, headline, tone };
}

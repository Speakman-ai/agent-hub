/**
 * What the places that see a defect report, and who hears about new links.
 *
 * A leaf without runtime imports, so that filing a card, starting a rollback and
 * merging can report without depending on the linking. Nothing here throws or
 * waits: linking must not hold up or fail any of them. Without a listener, as in
 * a second Hub, a report goes nowhere.
 */
import type { EscapedDefectLink } from '../../shared/utils/escapedDefects.js';
import type { SignalEvidence } from './signal-card-body.js';

export type DefectReport = { projectId: string } & (
  | {
      kind: 'signal_card';
      signalId: string;
      /** The problem came back after an earlier card was closed. */
      cameBack: boolean;
      evidence: SignalEvidence;
    }
  /** A rollback began to run: a person asked for it, or the deploy health watch started it. */
  | { kind: 'rollback'; deploymentId: string }
  /** A pull request was reverted from its page. */
  | { kind: 'revert'; prNumber: number; revertSha: string }
  /** Something merged, which may be a revert. Without a commit the branch is searched. */
  | { kind: 'merge'; mergedSha?: string }
);

const reportListeners = new Set<(report: DefectReport) => void>();

export function onDefectReport(next: (report: DefectReport) => void): () => void {
  reportListeners.add(next);
  return () => void reportListeners.delete(next);
}

export function reportDefect(report: DefectReport): void {
  for (const next of reportListeners) {
    try {
      next(report);
    } catch (err) {
      console.error(`[escaped-defects] ${report.projectId}: ${report.kind} was not taken:`, err);
    }
  }
}

/** `created` also for the link a person makes by naming another cause. */
export interface EscapedDefectEvent {
  type: 'created' | 'confirmed';
  link: EscapedDefectLink;
}
type LinkListener = (event: EscapedDefectEvent) => void | Promise<void>;
const linkListeners = new Set<LinkListener>();

/**
 * Hear of every link that is created or confirmed, after it is stored. Called in the
 * organization of the link (`org-context.ts`). Returns how to stop.
 */
export function onEscapedDefect(next: LinkListener): () => void {
  linkListeners.add(next);
  return () => void linkListeners.delete(next);
}

export function emitEscapedDefect(event: EscapedDefectEvent): void {
  const failed = (err: unknown): void =>
    console.error(`[escaped-defects] a listener failed on ${event.link.id}:`, err);
  for (const next of linkListeners) {
    try {
      Promise.resolve(next(event)).catch(failed);
    } catch (err) {
      failed(err);
    }
  }
}

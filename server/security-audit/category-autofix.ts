/**
 * Auto-fix for the Secrets, Code and IaC tabs. Dependencies keep their own
 * path in `autofix.ts`.
 *
 * Every finding an Auto-fix session is handed is recorded
 * (`security_scan_autofix_handed`). After a scan, a tab whose Auto-fix switch
 * is on is due while it has open findings that a run of this scan confirmed
 * and that no Auto-fix session has been handed; the tab's batch session (the
 * one the Autofix button starts) gets exactly those, and exactly those are
 * recorded. So nothing is owed by a guess about what a session saw:
 *
 * - A finding found while the tab's batch is still running stays unhanded and
 *   goes to the next batch.
 * - A finding whose scanner failed this scan is not confirmed and waits for a
 *   scan where it is; nothing about it is cleared meanwhile.
 * - Findings past the batch cap stay unhanded for the next batch.
 * - A finding that reopens is due again, whichever scan reopened it: the
 *   store drops a finding's record when it leaves open (fixed, dismissed,
 *   allowlisted), in the same write (scan-findings-store.ts).
 *
 * A handed finding a session did not fix is not handed again on its own; the
 * Autofix and Fix with agent buttons still act on it.
 */

import { securityAutofixCategoryActive } from '../../shared/utils/securityAutofix.js';
import { getDb } from '../db.js';
import { automaticWorkOwner, automaticWorkRefusal } from '../project-autonomy.js';
import type { Project } from '../types.js';
import { resolveSecurityAutoPrActor } from './actor-user.js';
import {
  NO_FIX_AGENT_ERROR,
  resolveSecurityFixAutomation,
  type SecurityAutofixDeps,
} from './autofix.js';
import {
  autofixScopeAfterScan,
  dispatchScanBatchFixSession,
  orderBatchFindings,
  SCAN_BATCH_MAX_FINDINGS,
  type CategoryFixOutcome,
  type ScanFixCategory,
} from './fix-batch.js';
import {
  findActiveScanFindingFixSession,
  resolveSecurityFixAgentId,
  scanFindingFixProjectRefusal,
} from './fix-session.js';
import type { RunAllResult } from './run-all.js';
import {
  createScanFindingsStore,
  type ScanFinding,
  type ScanFindingsStore,
} from './scan-findings-store.js';

const SCANNER_TABS: readonly ScanFixCategory[] = ['secret', 'code', 'iac'];

/**
 * Per scanner tab with Auto-fix on, the open findings a run of this scan
 * confirmed that no Auto-fix session has been handed. Tabs with none are left out.
 */
export function unhandedAutofixFindings(
  project: Project,
  scanStore: ScanFindingsStore,
  confirmedByRuns: ReadonlySet<string>,
): Map<ScanFixCategory, ScanFinding[]> {
  const out = new Map<ScanFixCategory, ScanFinding[]>();
  if (project.gitHost !== 'agenthub') return out;
  const handed = scanStore.autofixHandedIds(project.id);
  for (const category of SCANNER_TABS) {
    if (!securityAutofixCategoryActive(project, category)) continue;
    const due = scanStore
      .listFindings(project.id, { status: 'open', category })
      .filter(
        (f) => f.last_scan_id !== null && confirmedByRuns.has(f.last_scan_id) && !handed.has(f.id),
      );
    if (due.length > 0) out.set(category, due);
  }
  return out;
}

/**
 * Start the fix sessions a finished scan calls for. Null when nothing was
 * due. Never throws: a dispatch problem must not break the scan's caller.
 */
export function autofixScannerTabsAfterScan(
  deps: SecurityAutofixDeps,
  args: {
    project: Project;
    scan: Pick<RunAllResult, 'dependency' | 'runs'>;
    /** The human who started the scan; null for scheduled and push scans. */
    ownerUserId: string | null;
    unattended: boolean;
    log: (msg: string) => void;
    tag: string;
  },
): CategoryFixOutcome | null {
  const { project, log, tag } = args;
  try {
    if (project.gitHost !== 'agenthub') return null;
    const scanStore = deps.scanStore ?? createScanFindingsStore(getDb());

    const scope = autofixScopeAfterScan([...SCANNER_TABS], args.scan);
    const due = unhandedAutofixFindings(project, scanStore, scope.confirmedByRuns);
    if (due.size === 0) return null;
    if (args.unattended && automaticWorkRefusal(project, 'fix_session', 'security findings')) {
      return null;
    }
    const outcome: CategoryFixOutcome = { sessions: [], skipped: [] };
    const report = () => {
      for (const s of outcome.skipped) {
        log(`[${tag}] ${project.id}: auto-fix of ${s.category} skipped: ${s.error}`);
      }
      return outcome;
    };
    const refusal = scanFindingFixProjectRefusal(project);
    if (refusal) {
      for (const category of due.keys()) outcome.skipped.push({ category, error: refusal });
      return report();
    }
    const ownerUserId =
      args.ownerUserId ??
      (args.unattended ? automaticWorkOwner(project) : null) ??
      resolveSecurityAutoPrActor(project);
    const automation = resolveSecurityFixAutomation(project);
    const dispatch = deps.dispatchScanBatch ?? dispatchScanBatchFixSession;

    for (const [category, findings] of due) {
      // Choose the batch here, the same way the dispatcher does, so the
      // findings recorded as handed are exactly the ones in the session.
      const batch = orderBatchFindings(
        findings.filter((f) => !findActiveScanFindingFixSession(deps.stmts, project, f.id)),
      ).slice(0, SCAN_BATCH_MAX_FINDINGS);
      if (batch.length === 0) continue;
      try {
        const result = dispatch(deps, {
          project,
          category,
          findings: batch,
          ownerUserId,
          automation,
        });
        if (!result) {
          outcome.skipped.push({
            category,
            error: resolveSecurityFixAgentId(project)
              ? 'Every due finding already has its own fix session running.'
              : NO_FIX_AGENT_ERROR,
          });
          continue;
        }
        outcome.sessions.push({ category, ...result });
        if (result.reused) {
          log(
            `[${tag}] ${project.id}: ${category} fix session ${result.sessionId} is still running; ` +
              `${batch.length} finding(s) wait for the next scan after it`,
          );
          continue;
        }
        scanStore.markAutofixHanded(
          project.id,
          batch.map((f) => f.id),
          result.sessionId,
        );
        log(
          `[${tag}] ${project.id}: auto-fix started ${category} fix session ${result.sessionId} over ` +
            `${batch.length} finding(s)` +
            (findings.length > batch.length
              ? `, ${findings.length - batch.length} left for the next batch`
              : ''),
        );
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        outcome.skipped.push({
          category,
          error: `Could not start the fix session: ${msg.split('\n')[0]}`,
        });
      }
    }
    return report();
  } catch (err: unknown) {
    log(
      `[${tag}] ${project.id}: auto-fix dispatch failed: ${
        err instanceof Error ? err.message.split('\n')[0] : String(err)
      }`,
    );
    return null;
  }
}

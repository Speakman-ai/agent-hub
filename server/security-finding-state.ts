/**
 * The one answer to "how does this finding stand", from what the scans say and what Agent
 * Hub knows about its fix. The scan tables are evidence and are never changed to agree with
 * it. Every place that shows, counts or acts on the status of a finding of a self-running
 * project asks here (`trackedFindings` in `security-findings.ts`).
 *
 * | Scans say | Known about its fix                          | State             |
 * | --------- | -------------------------------------------- | ----------------- |
 * | anything  | nothing: another project, the option is off, | what the scans    |
 * |           | or not compared yet                          | say               |
 * | dismissed | anything                                     | `dismissed`       |
 * | fixed     | a merged fix of the live site, undecided     | `fix_unverified`  |
 * | fixed     | anything else: it was decided that the fix   | `fixed`           |
 * |           | worked, a scan read the merged code, or no   |                   |
 * |           | fix was merged                               |                   |
 * | open      | a merged fix, undecided                      | `fix_unverified`  |
 * | open      | a session works on it                        | `fix_in_progress` |
 * | open      | anything else                                | `open`            |
 *
 * "Undecided" ends with `fixed`, `still_found` or `not_live` (`security-fix-outcome.ts`).
 * The live site needs that decision even when the scans say fixed, because the scan that
 * missed the finding may have looked at a version without the fix.
 */
import type { SecurityFindingState } from '../shared/utils/securityScanner.js';

export type ScanStatus = 'open' | 'fixed' | 'dismissed';

export interface KnownFix {
  /** What a merged fix that nothing is decided about changed. */
  merged: 'live_site' | 'code' | null;
  /** A session works on the card of the finding. */
  inWork: boolean;
}

export function findingState(scans: ScanStatus, fix: KnownFix | null): SecurityFindingState {
  if (!fix || scans === 'dismissed') return scans;
  if (scans === 'fixed') return fix.merged === 'live_site' ? 'fix_unverified' : 'fixed';
  if (fix.merged) return 'fix_unverified';
  return fix.inWork ? 'fix_in_progress' : 'open';
}

/** Under which of the three filters of the Security page it is. Only a verified fix is fixed. */
export const statusOfState = (state: SecurityFindingState): ScanStatus =>
  state === 'fixed' || state === 'dismissed' ? state : 'open';

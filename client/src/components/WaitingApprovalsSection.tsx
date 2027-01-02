import {
  approvalSourceLabel,
  approvalsForSettings,
  describeApproval,
  formatApprovalExpiry,
} from '@shared/utils/approvals';
import { formatPolicyDomain } from '@shared/utils/desktopAppPolicy';
import { usePendingApprovals } from '@shared/hooks/usePendingApprovals';
import { approvalSource } from '../utils/approvalSource';
import ApprovalActions from './ApprovalActions';

/** Settings → Approvals: what self-running projects wait for. Nothing when that is nothing. */
export default function WaitingApprovalsSection() {
  const { pending, drop } = usePendingApprovals(approvalSource);
  const waiting = approvalsForSettings(pending);
  if (waiting.length === 0) return null;

  return (
    <section className="mb-8 space-y-3" data-testid="waiting-approvals">
      <div>
        <h3 className="text-lg font-semibold">Waiting for you</h3>
        <p className="text-sm text-gray-400">
          What your self-running projects asked and do not do without your answer.
        </p>
      </div>
      <ul className="divide-y divide-gray-800 rounded-lg border border-gray-800 bg-gray-900/40">
        {waiting.map((a) => (
          <li key={a.id} className="space-y-1.5 px-4 py-3" data-testid="waiting-approval">
            <div className="text-xs text-gray-500">{approvalSourceLabel(a)}</div>
            <div className="flex flex-wrap items-baseline gap-x-2 text-sm">
              <span className="break-words text-gray-200">{describeApproval(a)}</span>
              <span className="text-xs text-gray-500">{formatApprovalExpiry(a.expiresAt)}</span>
            </div>
            {a.domain && <p className="text-xs text-gray-400">on {formatPolicyDomain(a.domain)}</p>}
            {a.details && (
              <p className="whitespace-pre-wrap break-words text-xs text-gray-400">{a.details}</p>
            )}
            <ApprovalActions approval={a} onSettled={drop} testIdPrefix="waiting-approval" />
          </li>
        ))}
      </ul>
    </section>
  );
}

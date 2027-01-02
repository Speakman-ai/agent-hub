import { ShieldAlert } from 'lucide-react';
import {
  approvalSourceLabel,
  describeApproval,
  formatApprovalExpiry,
} from '@shared/utils/approvals';
import { formatPolicyDomain } from '@shared/utils/desktopAppPolicy';
import { usePendingApprovals } from '@shared/hooks/usePendingApprovals';
import { approvalSource } from '../utils/approvalSource';
import ApprovalActions from './ApprovalActions';

interface SessionApprovalBannerProps {
  sessionId: string;
  /**
   * Also show what the user's other sessions are waiting on (the Assistant
   * chat), each with where it came from, so it can be answered from here.
   */
  includeOtherSessions?: boolean;
  onOpenSession?: (agentId: string, sessionId: string) => void;
}

/**
 * Pending approvals for one session, shown above the composer. The agent's
 * turn is parked until each one is answered, so this stays visible until the
 * server says it settled (answered here, from the bell, from a phone, or by
 * timeout / Stop).
 */
export default function SessionApprovalBanner({
  sessionId,
  includeOtherSessions = false,
  onOpenSession,
}: SessionApprovalBannerProps) {
  const { pending, drop } = usePendingApprovals(
    approvalSource,
    includeOtherSessions ? {} : { sessionId },
  );
  if (pending.length === 0) return null;

  return (
    <div className="mx-3 mb-2 space-y-2" data-testid="session-approval-banner">
      {pending.map((a) => {
        const elsewhere = a.sessionId !== sessionId;
        return (
          <div
            key={a.id}
            role="alert"
            className="rounded-md border border-amber-600/50 bg-amber-950/40 px-3 py-2.5 text-sm"
            data-testid="session-approval"
          >
            <div className="flex items-start gap-2">
              <ShieldAlert size={16} className="mt-0.5 shrink-0 text-amber-400" />
              <div className="min-w-0 flex-1 space-y-1.5">
                {elsewhere && (
                  <div className="flex flex-wrap items-baseline gap-x-2 text-xs text-amber-200/80">
                    <span data-testid="session-approval-source">{approvalSourceLabel(a)}</span>
                    {onOpenSession && a.sessionId && (
                      <button
                        type="button"
                        onClick={() => onOpenSession(a.agentId, a.sessionId)}
                        className="text-blue-300 hover:text-blue-200 underline-offset-2 hover:underline"
                        data-testid="session-approval-open"
                      >
                        Open session
                      </button>
                    )}
                  </div>
                )}
                <div className="flex flex-wrap items-baseline gap-x-2">
                  <span className="font-medium text-amber-100">Approval needed:</span>
                  <span className="break-words text-amber-50">{describeApproval(a)}</span>
                  <span className="text-[11px] text-amber-300/70">
                    {formatApprovalExpiry(a.expiresAt)}
                  </span>
                </div>
                {a.domain && (
                  <p className="text-xs text-amber-200/80">on {formatPolicyDomain(a.domain)}</p>
                )}
                {a.details && (
                  <p className="whitespace-pre-wrap break-words text-xs text-amber-100/80">
                    {a.details}
                  </p>
                )}
                <ApprovalActions approval={a} onSettled={drop} testIdPrefix="session-approval" />
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

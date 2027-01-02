import {
  usePendingApprovals as usePendingApprovalsOf,
  type ApprovalSource,
} from '@shared/hooks/usePendingApprovals';
import { api } from '../utils/api';
import { approvalEvents } from '../utils/approvalEvents';

const SOURCE: ApprovalSource = {
  list: (opts) => api.listMyApprovals(opts),
  subscribe: (listener) => approvalEvents.subscribe(listener),
};

/** The shared hook on this app's API and WebSocket. */
export const usePendingApprovals = (opts?: { sessionId?: string | null; enabled?: boolean }) =>
  usePendingApprovalsOf(SOURCE, opts);

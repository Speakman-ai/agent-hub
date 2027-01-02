import type { ApprovalSource } from '@shared/hooks/usePendingApprovals';
import { APPROVAL_WS_EVENT } from '../components/ApprovalActions';
import { api } from './api';

/** This app's API and WebSocket for `usePendingApprovals`. */
export const approvalSource: ApprovalSource = {
  list: (opts) => api.listMyApprovals(opts),
  subscribe: (listener) => {
    const onEvent = (e: Event) => {
      const data = (e as CustomEvent).detail as Record<string, unknown> | null;
      if (data) listener(data);
    };
    window.addEventListener(APPROVAL_WS_EVENT, onEvent);
    return () => window.removeEventListener(APPROVAL_WS_EVENT, onEvent);
  },
};

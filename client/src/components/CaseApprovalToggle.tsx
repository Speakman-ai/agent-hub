import { useState } from 'react';
import {
  CASE_APPROVAL_LABELS,
  caseApprovalOf,
  sessionHasCaseApproval,
} from '@shared/utils/acceptanceCaseReview';
import type { AcceptanceCaseApproval } from '@shared/utils/acceptanceCases';
import {
  SESSION_ACTION_MENU_ITEM_CLASS,
  type SessionActionControlVariant,
} from '../utils/sessionActionMenu';

const TITLES: Record<AcceptanceCaseApproval, string> = {
  person: 'You approve the acceptance cases of this session. Click to let Agent Hub approve them.',
  auto: 'Agent Hub approves the acceptance cases of this session. Click to approve them yourself.',
};

/** Who approves the session's acceptance cases. Settled once they are approved. */
export default function CaseApprovalToggle({
  session,
  agentRole,
  disabled = false,
  onChange,
  onError,
  variant = 'toolbar',
}: {
  session: any;
  agentRole?: string | null;
  disabled?: boolean;
  onChange: (patch: { acceptance_case_approval: AcceptanceCaseApproval }) => Promise<void>;
  onError: (message: string) => void;
  variant?: SessionActionControlVariant;
}) {
  const [pending, setPending] = useState(false);
  if (!sessionHasCaseApproval(session, { agentRole })) return null;

  const value = caseApprovalOf(session.acceptance_case_approval);
  const auto = value === 'auto';
  const approved = session.acceptance_case_state === 'approved';

  async function toggle() {
    setPending(true);
    try {
      await onChange({ acceptance_case_approval: auto ? 'person' : 'auto' });
    } catch (err: any) {
      onError(err?.message || 'Could not change who approves the acceptance cases');
    } finally {
      setPending(false);
    }
  }

  return (
    <button
      type="button"
      role="switch"
      aria-checked={auto}
      aria-label={`Acceptance cases: ${CASE_APPROVAL_LABELS.auto}`}
      title={approved ? 'The acceptance cases are already approved.' : TITLES[value]}
      disabled={disabled || pending || approved}
      data-testid="case-approval-toggle"
      onClick={() => void toggle()}
      className={
        variant === 'menu'
          ? SESSION_ACTION_MENU_ITEM_CLASS
          : 'inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-slate-700/70 bg-slate-900/50 px-2.5 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800/70 disabled:cursor-not-allowed disabled:opacity-60'
      }
    >
      <span
        aria-hidden
        className={`h-3.5 w-6 rounded-full p-0.5 transition-colors ${auto ? 'bg-indigo-400' : 'bg-slate-600'}`}
      >
        <span
          className={`block h-2.5 w-2.5 rounded-full bg-white transition-transform ${auto ? 'translate-x-2.5' : ''}`}
        />
      </span>
      <span>
        <span className="text-slate-400">Cases:</span> {CASE_APPROVAL_LABELS[value]}
      </span>
    </button>
  );
}

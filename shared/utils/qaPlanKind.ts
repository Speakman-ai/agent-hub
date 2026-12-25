/**
 * Who a QA plan belongs to. People write, approve and sign off `manual` plans.
 * The server generates and approves the others, so nobody edits, signs off or
 * reruns them from the plan page.
 */
export const QA_PLAN_KINDS = ['manual', 'release_sweep', 'finalize', 'readiness'] as const;
export type QaPlanKind = (typeof QA_PLAN_KINDS)[number];

/** Why people cannot change this plan, or null for a manual one. */
export function qaPlanManagedReason(kind: QaPlanKind | null | undefined): string | null {
  switch (kind) {
    case 'release_sweep':
      return 'Agent Hub generated this plan for a release sweep.';
    case 'finalize':
      return 'Agent Hub generated this plan for a Finalize run.';
    case 'readiness':
      return 'Agent Hub generated this plan for a QA readiness check.';
    default:
      return null;
  }
}

/** Shown where a plan has no target URL: each Finalize run boots its own environment. */
export const QA_FINALIZE_TARGET_LABEL = 'Disposable Finalize environment';

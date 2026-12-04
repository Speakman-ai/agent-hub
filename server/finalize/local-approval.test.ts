import { describe, expect, it } from 'vitest';
import type { FinalizeRunRow } from '../types.js';
import { findReusableLocalApproval, latestLocalApprovalFor } from './local-approval.js';

const SHA = 'a'.repeat(40);
const approval = {
  id: 'local-1',
  session_id: 's1',
  project_id: 'p1',
  runner_machine_id: 'm1',
  runner_machine_name: 'Laptop',
  mode: 'review',
  status: 'ready_to_push',
  reviewer_verdict: 'approved',
  validated_head_sha: SHA,
} as FinalizeRunRow;

const lookup = (row: FinalizeRunRow | undefined) => ({
  getFinalizeRun: { get: (id: string) => (row && row.id === id ? row : undefined) },
});

describe('findReusableLocalApproval', () => {
  const args = { approvalRunId: 'local-1', sessionId: 's1', projectId: 'p1', headSha: SHA };

  it('reuses a machine approval of exactly this commit for this session', () => {
    expect(findReusableLocalApproval(lookup(approval), args)).toBe(approval);
  });

  it('refuses any other head, session, project, or an unknown id', () => {
    expect(
      findReusableLocalApproval(lookup(approval), { ...args, headSha: 'b'.repeat(40) }),
    ).toBeNull();
    expect(findReusableLocalApproval(lookup(approval), { ...args, sessionId: 's2' })).toBeNull();
    expect(findReusableLocalApproval(lookup(approval), { ...args, projectId: 'p2' })).toBeNull();
    expect(
      findReusableLocalApproval(lookup(approval), { ...args, approvalRunId: 'nope' }),
    ).toBeNull();
    expect(
      findReusableLocalApproval(lookup(approval), { ...args, approvalRunId: null }),
    ).toBeNull();
  });

  it.each([
    { runner_machine_id: null },
    { mode: 'full' },
    { status: 'pushed' },
    { reviewer_verdict: 'changes_requested' },
    { validated_head_sha: null },
  ] as Array<Partial<FinalizeRunRow>>)(
    'refuses a row that is not a parked machine approval: %o',
    (over) => {
      expect(findReusableLocalApproval(lookup({ ...approval, ...over }), args)).toBeNull();
    },
  );
});

describe('latestLocalApprovalFor', () => {
  it('returns the latest review run only when it approved this head on a machine', () => {
    const stmts = (row: FinalizeRunRow | undefined) => ({
      getLatestReviewRunForSession: { get: () => row },
    });
    expect(latestLocalApprovalFor(stmts(approval), 's1', SHA)).toBe(approval);
    expect(latestLocalApprovalFor(stmts(approval), 's1', 'b'.repeat(40))).toBeNull();
    expect(
      latestLocalApprovalFor(stmts({ ...approval, runner_machine_id: null }), 's1', SHA),
    ).toBeNull();
    expect(latestLocalApprovalFor(stmts(undefined), 's1', SHA)).toBeNull();
  });
});

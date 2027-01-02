import { describe, expect, it } from 'vitest';
import {
  alwaysAllowLabel,
  answerErrorMessage,
  CHROME_SESSION_APPROVAL_ACTION,
  decisionResultLabel,
  approvalIdFromNotification,
  describeApproval,
  formatApprovalExpiry,
  groupApprovalRules,
  groupCommandApprovalRules,
  pushActionDecision,
  pushCategoryIdFor,
  allowSessionLabel,
  approvalSourceLabel,
  approvalsForSettings,
  reconcilePendingApprovals,
  sortPendingApprovals,
  withoutApproval,
  type ApprovalRuleWire,
  type ApprovalWire,
} from './approvals';

function approval(id: string, over: Partial<ApprovalWire> = {}): ApprovalWire {
  return {
    id,
    sessionId: 's1',
    agentId: 'a1',
    projectId: 'p1',
    action: 'send',
    target: 'email to ann',
    domain: 'mail.example.com',
    details: '',
    status: 'pending',
    resolution: null,
    ruleId: null,
    canRemember: true,
    requestedAt: 1,
    expiresAt: 2,
    resolvedAt: null,
    ...over,
  };
}

function rule(id: string, profileId: string, domain: string, action = 'send'): ApprovalRuleWire {
  return {
    id,
    profileId,
    userId: 'u1',
    domain,
    action,
    effect: 'allow',
    sourceRequestId: null,
    createdAt: '2026-10-15 00:00:00',
  };
}

describe('approval notification helpers', () => {
  it('reads the approval id from an approval bell row only', () => {
    expect(
      approvalIdFromNotification({ category: 'approval_requested', data: { approvalId: 'ap1' } }),
    ).toBe('ap1');
    expect(
      approvalIdFromNotification({ data: { type: 'approval_requested', approvalId: 'ap2' } }),
    ).toBe('ap2');
    expect(
      approvalIdFromNotification({ category: 'awaiting_feedback', data: { approvalId: 'x' } }),
    ).toBeNull();
    expect(
      approvalIdFromNotification({
        data: { type: 'approval_requested', approval: { id: 'ap3' } },
      }),
    ).toBe('ap3');
    expect(approvalIdFromNotification({ category: 'approval_requested', data: null })).toBeNull();
  });

  it('maps push action buttons to decisions and ignores the default tap', () => {
    expect(pushActionDecision('allow_once')).toBe('allow_once');
    expect(pushActionDecision('deny')).toBe('deny');
    expect(pushActionDecision('allow_session')).toBe('allow_session');
    expect(pushActionDecision('always_allow')).toBeNull();
    expect(pushActionDecision('expo.modules.notifications.actions.DEFAULT')).toBeNull();
  });

  it('only approval pushes get a category id', () => {
    expect(pushCategoryIdFor('approval_requested')).toBe('approval_requested');
    expect(pushCategoryIdFor('awaiting_feedback')).toBeUndefined();
    expect(pushCategoryIdFor(undefined)).toBeUndefined();
  });

  it('picks the session category when the approval can be allowed for the session', () => {
    expect(pushCategoryIdFor('approval_requested', { canAllowSession: true })).toBe(
      'approval_requested_session',
    );
    expect(
      pushCategoryIdFor('approval_requested', {
        approval: { sessionGrant: { action: 'submit', domain: null } },
      }),
    ).toBe('approval_requested_session');
    expect(pushCategoryIdFor('approval_requested', { canAllowSession: false })).toBe(
      'approval_requested',
    );
  });
});

describe('Allow for this session labels', () => {
  it('names what the session grant covers', () => {
    expect(allowSessionLabel({ sessionGrant: { action: 'submit', domain: null } })).toBe(
      'Allow every submit this session',
    );
    expect(allowSessionLabel({ sessionGrant: { action: 'click', domain: 'shop.example' } })).toBe(
      'Allow every click on shop.example this session',
    );
    expect(allowSessionLabel({ sessionGrant: null })).toBeNull();
    expect(allowSessionLabel({})).toBeNull();
    expect(decisionResultLabel('allow_session')).toBe('Allowed for this session');
  });

  it('labels approvals from other sessions', () => {
    expect(approvalSourceLabel({ sessionName: 'Leads', projectName: 'Home' })).toBe('Leads · Home');
    expect(approvalSourceLabel({ sessionName: null, projectName: null })).toBe('Untitled session');
    // A deploy trigger has no session behind it.
    expect(approvalSourceLabel({ sessionId: '', sessionName: null, projectName: 'Home' })).toBe(
      'Home',
    );
  });
});

describe('pending list helpers', () => {
  it('sorts pending oldest first and drops settled rows', () => {
    const list = [
      approval('b', { requestedAt: 5 }),
      approval('a', { requestedAt: 2 }),
      approval('c', { status: 'denied' }),
    ];
    expect(sortPendingApprovals(list).map((a) => a.id)).toEqual(['a', 'b']);
    expect(withoutApproval(list, 'b').map((a) => a.id)).toEqual(['a', 'c']);
  });

  it('drops settled ids from a late snapshot', () => {
    const list = [approval('a', { requestedAt: 3 }), approval('b', { requestedAt: 1 })];
    expect(reconcilePendingApprovals(list, new Set(['a'])).map((a) => a.id)).toEqual(['b']);
    expect(reconcilePendingApprovals(list, new Set()).map((a) => a.id)).toEqual(['b', 'a']);
  });

  it('formats expiry and description', () => {
    expect(formatApprovalExpiry(1000, 2000)).toBe('expired');
    expect(formatApprovalExpiry(30_000, 0)).toBe('expires in under a minute');
    expect(formatApprovalExpiry(12 * 60_000, 0)).toBe('expires in 12m');
    expect(formatApprovalExpiry(3 * 3_600_000 + 5, 0)).toBe('expires in 3h');
    expect(describeApproval({ action: 'delete', target: 'row 4' })).toBe('delete row 4');
    expect(describeApproval({ action: 'publish', target: '' })).toBe('publish');
    expect(
      describeApproval({ action: 'run_command', target: 'npm test', commandTool: 'Bash' }),
    ).toBe('run npm test');
    expect(describeApproval({ action: 'run_command', target: 'x' })).toBe('run_command x');
    expect(describeApproval({ action: 'send', target: 'x'.repeat(200) }).length).toBe(145);
  });

  it('explains a 409 as no longer waiting', () => {
    expect(answerErrorMessage({ status: 409, message: '' })).toMatch(/no longer waiting/);
    expect(answerErrorMessage(new Error('boom'))).toBe('boom');
    expect(answerErrorMessage(null)).toBe('Could not send your answer.');
  });
});

describe('groupApprovalRules', () => {
  it('groups by profile with readable labels and keeps unknown profiles', () => {
    const groups = groupApprovalRules(
      [rule('r1', 'p2', 'z.com'), rule('r2', 'p1', 'b.com'), rule('r3', 'p2', 'a.com')],
      [{ id: 'p2', agentName: 'Researcher', projectName: 'Hub' }],
    );
    expect(groups.map((g) => g.label)).toEqual(['Browser profile', 'Researcher · Hub']);
    expect(groups[1].rules.map((r) => r.id)).toEqual(['r3', 'r1']);
  });
});

describe('groupCommandApprovalRules', () => {
  const cmd = (
    id: string,
    projectId: string,
    projectName: string,
    tool: string,
    ruleKey: string,
  ) => ({
    id,
    userId: 'u1',
    projectId,
    projectName,
    tool,
    ruleKey,
    sourceRequestId: null,
    createdAt: '2026-12-01 00:00:00',
  });

  it('groups by project name and sorts rules by tool then key', () => {
    const groups = groupCommandApprovalRules([
      cmd('c1', 'p-z', 'Zeta', 'Bash', 'npm test'),
      cmd('c2', 'p-a', 'Alpha', 'Edit', '/b.ts'),
      cmd('c3', 'p-a', 'Alpha', 'Bash', 'ls'),
      cmd('c4', 'p-a', '', 'Bash', 'a'),
    ]);
    expect(groups.map((g) => g.label)).toEqual(['Alpha', 'Zeta']);
    expect(groups[0].rules.map((r) => r.id)).toEqual(['c4', 'c3', 'c2']);
  });
});

describe('session-scoped remembering (Chrome access)', () => {
  it('labels the remembering answer by its scope', () => {
    expect(alwaysAllowLabel({ rememberScope: 'session' })).toBe('Allow for this session');
    expect(alwaysAllowLabel({ rememberScope: 'rule' })).toBe('Always allow');
    expect(alwaysAllowLabel({})).toBe('Always allow');
    expect(decisionResultLabel('always_allow', { rememberScope: 'session' })).toBe(
      'Allowed for this session',
    );
    expect(decisionResultLabel('always_allow')).toBe('Always allowed');
  });

  it('describes the Chrome access request in plain words', () => {
    expect(
      describeApproval({ action: CHROME_SESSION_APPROVAL_ACTION, target: 'your Chrome' }),
    ).toBe('use your Chrome');
  });
});

describe('approvalsForSettings', () => {
  it('has only what a self-running project waits for', () => {
    const asked = approval('a1', { alwaysAskKind: 'outside_message' });
    const list = [asked, approval('a2'), approval('a3', { alwaysAskKind: null })];
    expect(approvalsForSettings(list)).toEqual([asked]);
  });
});

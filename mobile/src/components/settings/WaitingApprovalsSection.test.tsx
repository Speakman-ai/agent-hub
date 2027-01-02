import type { ReactTestRenderer } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

process.env.NODE_ENV = 'development';
const React = (await import('react')).default;
const TestRenderer = (await import('react-test-renderer')).default;

function nativeHost(name: string) {
  return ({ children, ...props }: any) => React.createElement(name, props, children);
}

const testState = vi.hoisted(() => ({
  api: { listMyApprovals: vi.fn(), answerApproval: vi.fn() },
}));

vi.mock('react-native', () => ({
  ActivityIndicator: nativeHost('ActivityIndicator'),
  StyleSheet: { create: (styles: any) => styles },
  Text: nativeHost('Text'),
  TouchableOpacity: nativeHost('TouchableOpacity'),
  View: nativeHost('View'),
}));
vi.mock('../../utils/api', () => ({ api: testState.api }));

const { default: WaitingApprovalsSection } = await import('./WaitingApprovalsSection');

function approval(id: string, over: Record<string, unknown> = {}) {
  return {
    id,
    sessionId: 's1',
    agentId: 'a1',
    projectId: 'p1',
    action: 'send',
    target: 'email to ann',
    domain: 'mail.example.com',
    details: 'Q3 numbers',
    status: 'pending',
    resolution: null,
    ruleId: null,
    canRemember: true,
    requestedAt: 1,
    expiresAt: Date.now() + 2 * 3_600_000 + 60_000,
    resolvedAt: null,
    alwaysAskKind: 'outside_message',
    sessionName: 'Policy page',
    projectName: 'Shop',
    ...over,
  };
}

async function flush() {
  await TestRenderer.act(async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  });
}

async function render(el: any) {
  let r!: ReactTestRenderer;
  await TestRenderer.act(async () => {
    r = TestRenderer.create(el);
  });
  await flush();
  return r;
}

const allText = (r: ReactTestRenderer) =>
  r.root
    .findAllByType('Text' as any)
    .flatMap((t) => [].concat(t.props.children))
    .filter((c) => typeof c === 'string')
    .join(' ');

const byTestId = (r: ReactTestRenderer, id: string) =>
  r.root.findAll((n) => n.props.testID === id && typeof n.type === 'string');

describe('mobile WaitingApprovalsSection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    testState.api.listMyApprovals.mockResolvedValue({ approvals: [approval('ap1')] });
    testState.api.answerApproval.mockResolvedValue({ approval: approval('ap1'), ruleId: null });
  });

  it('lists what a self-running project waits for, and drops it once allowed', async () => {
    const r = await render(<WaitingApprovalsSection />);
    for (const text of ['Policy page · Shop', 'send email to ann', 'Q3 numbers']) {
      expect(allText(r)).toContain(text);
    }
    await TestRenderer.act(async () => {
      byTestId(r, 'waiting-approval-allow_once')[0]!.props.onPress();
    });
    await flush();
    expect(testState.api.answerApproval).toHaveBeenCalledWith('ap1', 'allow_once');
    expect(byTestId(r, 'waiting-approval')).toHaveLength(0);
  });

  it('shows nothing for a request of an ordinary project', async () => {
    testState.api.listMyApprovals.mockResolvedValue({
      approvals: [approval('ap1', { alwaysAskKind: null })],
    });
    expect((await render(<WaitingApprovalsSection />)).toJSON()).toBeNull();
  });
});

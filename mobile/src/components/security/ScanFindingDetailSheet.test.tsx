import type { ReactTestRenderer } from 'react-test-renderer';
import { describe, expect, it, vi, beforeEach } from 'vitest';

const alert = vi.fn();
vi.mock('react-native', () => ({
  StyleSheet: { create: (s: any) => s },
  TouchableOpacity: 'TouchableOpacity',
  Text: 'Text',
  View: 'View',
  ScrollView: 'ScrollView',
  TextInput: 'TextInput',
  Modal: 'Modal',
  Linking: { openURL: vi.fn(async () => {}) },
  Alert: { alert: (...args: any[]) => alert(...args) },
}));
vi.mock('../../theme/colors', () => ({ colors: new Proxy({}, { get: () => '#000' }) }));
const fixSecurityFinding = vi.fn();
const dismissSecurityFinding = vi.fn();
vi.mock('../../utils/api', () => ({ api: { fixSecurityFinding, dismissSecurityFinding } }));

const originalNodeEnv = process.env.NODE_ENV;
process.env.NODE_ENV = 'development';
const React = await import('react');
const TestRenderer = (await import('react-test-renderer')).default;
const { default: ScanFindingDetailSheet } = await import('./ScanFindingDetailSheet');
const { default: ScanFindingRow } = await import('./ScanFindingRow');
process.env.NODE_ENV = originalNodeEnv;
const act = TestRenderer.act;

const codeFinding = {
  id: 'f1',
  category: 'code',
  scanner: 'opengrep',
  rule_id: 'sql-injection',
  severity: 'high',
  status: 'open',
  title: 'SQL built from input',
  description: 'Query concatenates input (CWE-89). Fix: use bound parameters.',
  file_path: 'server/db.ts',
  line: 12,
  controls: ['SOC2-CC6.1'],
  triage: { verdict: 'likely_real', explanation: 'Reachable from a route.' },
};

const texts = (r: ReactTestRenderer) =>
  r.root
    .findAllByType('Text' as any)
    .map((n) => [n.props.children].flat().join(''))
    .join(' | ');

async function render(finding: any, props: Record<string, any> = {}) {
  let r!: ReactTestRenderer;
  await act(async () => {
    r = TestRenderer.create(
      <ScanFindingDetailSheet
        finding={finding}
        projectId="p"
        onClose={() => {}}
        onDismissed={props.onDismissed ?? (() => {})}
        onOpenSession={props.onOpenSession ?? (() => {})}
      />,
    );
  });
  return r;
}

describe('ScanFindingDetailSheet (mobile)', () => {
  beforeEach(() => {
    alert.mockReset();
    fixSecurityFinding.mockReset();
    dismissSecurityFinding.mockReset();
  });

  it('shows rule, CWE, controls, location, fix hint and triage', async () => {
    const r = await render(codeFinding);
    const t = texts(r);
    expect(t).toContain('sql-injection');
    expect(t).toContain('CWE-89');
    expect(t).toContain('SOC 2 CC6.1');
    expect(t).toContain('server/db.ts:12');
    expect(t).toContain('use bound parameters.');
    expect(t).toContain('Likely real');
    expect(t).toContain('Reachable from a route.');
    expect(r.root.findAllByProps({ testID: 'scan-finding-fix' })).toHaveLength(1);
    r.unmount();
  });

  it('says that a fix is not confirmed, what each scan saw, and offers no Fix', async () => {
    const finding = {
      ...{ ...codeFinding, category: 'live_site', file_path: null },
      tracking: {
        ...{ state: 'fix_unverified', scanStatus: 'fixed', fixLive: true, text: 'A fix is live.' },
        scans: [
          { at: 1, result: 'not_found', commit: 'abcdef0123', deploymentId: null, hasFix: false },
        ],
      },
    };
    const r = await render(finding);
    expect(texts(r)).toContain('A fix is live.');
    expect(texts(r)).toContain('Scan of commit abcdef0, without the fix: did not find it');
    expect(r.root.findAllByProps({ testID: 'scan-finding-fix' })).toHaveLength(0);
    r.unmount();
    let row!: ReactTestRenderer;
    await act(async () => {
      row = TestRenderer.create(<ScanFindingRow finding={finding} onPress={() => {}} />);
    });
    expect(texts(row)).toContain('Fix live, not confirmed by a scan');
    row.unmount();
  });

  it('shows the resource and region for cloud findings and offers no Fix', async () => {
    const r = await render({
      ...codeFinding,
      category: 'cloud',
      file_path: null,
      line: null,
      resource: 'arn:aws:s3:us-east-1:123:bucket/x',
      description: 'Bucket is public. Fix: turn on Block Public Access.',
    });
    const t = texts(r);
    expect(t).toContain('arn:aws:s3:us-east-1:123:bucket/x');
    expect(t).toContain('in us-east-1');
    expect(t).toContain('Fix in AWS: ');
    expect(r.root.findAllByProps({ testID: 'scan-finding-fix' })).toHaveLength(0);
    expect(r.root.findAllByProps({ testID: 'scan-finding-dismiss' }).length).toBeGreaterThan(0);
    r.unmount();
  });

  it('starts a fix session and offers to open it', async () => {
    fixSecurityFinding.mockResolvedValue({ sessionId: 's1', agentId: 'dev' });
    const onOpenSession = vi.fn();
    const r = await render(codeFinding, { onOpenSession });
    await act(async () => {
      await r.root.findByProps({ testID: 'scan-finding-fix' }).props.onPress();
    });
    expect(fixSecurityFinding).toHaveBeenCalledWith('p', 'f1');
    const [title, , buttons] = alert.mock.calls[0];
    expect(title).toBe('Fix session started');
    buttons.find((b: any) => b.text === 'Open session').onPress();
    expect(onOpenSession).toHaveBeenCalledWith({ sessionId: 's1', agentId: 'dev' });
    r.unmount();
  });

  it('dismisses with the typed reason', async () => {
    dismissSecurityFinding.mockResolvedValue({});
    const onDismissed = vi.fn();
    const r = await render(codeFinding, { onDismissed });
    await act(async () => {
      r.root.findByProps({ testID: 'scan-finding-dismiss' }).props.onPress();
    });
    await act(async () => {
      r.root
        .findByProps({ testID: 'scan-finding-dismiss-reason' })
        .props.onChangeText(' accepted risk ');
    });
    await act(async () => {
      await r.root.findByProps({ testID: 'scan-finding-dismiss-confirm' }).props.onPress();
    });
    expect(dismissSecurityFinding).toHaveBeenCalledWith('p', 'f1', { reason: 'accepted risk' });
    expect(onDismissed).toHaveBeenCalledWith('f1');
    r.unmount();
  });
});

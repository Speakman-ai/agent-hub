import type { ReactTestRenderer } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({
  View: 'View',
  Text: 'Text',
  TouchableOpacity: 'TouchableOpacity',
}));
vi.mock('../theme/colors', () => ({ colors: new Proxy({}, { get: () => '#000' }) }));
const getProjectDesktopRunners = vi.fn();
vi.mock('../utils/api', () => ({ api: { getProjectDesktopRunners } }));

const originalNodeEnv = process.env.NODE_ENV;
process.env.NODE_ENV = 'development';
const React = await import('react');
const TestRenderer = (await import('react-test-renderer')).default;
const { default: ProjectSessionSections } = await import('./ProjectSessionSections');
process.env.NODE_ENV = originalNodeEnv;
const act = TestRenderer.act;

describe('ProjectSessionSections (mobile)', () => {
  it('never offers a Local section: sessions on this phone always live on the Hub', async () => {
    getProjectDesktopRunners.mockResolvedValue({
      runners: [{ machineId: 'mac', machineName: 'Ryan Mac', linked: true }],
    });
    const onNewSession = vi.fn();
    let r!: ReactTestRenderer;
    await act(async () => {
      r = TestRenderer.create(
        <ProjectSessionSections projectId="p" scopeKey="alice" onNewSession={onNewSession}>
          {(forAgent) =>
            forAgent('dev', [{ id: 'cloud' }]).render((section) =>
              section.sessions.map((s) => <React.Fragment key={s.id} />),
            )
          }
        </ProjectSessionSections>,
      );
    });
    const keys = r.root
      .findAll(
        (n) => typeof n.props.testID === 'string' && n.props.testID.startsWith('session-section-'),
      )
      .map((n) => n.props.testID);
    expect(keys).toEqual(['session-section-dev-cloud', 'session-section-dev-machine:mac']);
    const labels = r.root.findAllByType('Text' as never).map((n) => n.props.children);
    expect(labels).toContain('Cloud');
    expect(labels).not.toContain('Local');
    await act(async () => {
      r.root.findByProps({ accessibilityLabel: 'New session in Cloud' }).props.onPress();
    });
    expect(onNewSession).toHaveBeenCalledWith('dev');
    r.unmount();
  });
});

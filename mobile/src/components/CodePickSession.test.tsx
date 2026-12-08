import type { ReactTestRenderer } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';

process.env.NODE_ENV = 'development';

vi.mock('react-native', () => ({
  FlatList: ({ data, renderItem, ListEmptyComponent }: any) =>
    data.length ? data.map((item: any) => renderItem({ item })) : ListEmptyComponent,
  Modal: 'Modal',
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  StyleSheet: { create: (s: any) => s },
  Text: 'Text',
  TouchableOpacity: 'TouchableOpacity',
  View: 'View',
}));
vi.mock('./HubIcon', () => ({ default: 'HubIcon' }));
vi.mock('./AppIcon', () => ({ default: 'AppIcon' }));
vi.mock('../theme/colors', () => ({ colors: new Proxy({}, { get: () => '#000' }) }));
const getSessions = vi.fn(async (agentId: string) =>
  agentId === 'b1'
    ? [{ id: 'sb1', name: 'B one', updated_at: '2026-01-01' }]
    : [{ id: 'sb2', name: 'B two', updated_at: '2026-02-01' }],
);
vi.mock('../utils/api', () => ({ api: { getSessions } }));
const app = vi.hoisted(() => ({ current: {} as any }));
vi.mock('../context/AppContext', () => ({ useApp: () => app.current }));

const React = await import('react');
const { default: TestRenderer, act } = await import('react-test-renderer');
const { default: CodePickSession } = await import('./CodePickSession');

describe('CodePickSession', () => {
  it("lists every agent's sessions of the displayed project while another project's agent is active", async () => {
    app.current = {
      projects: [
        { id: 'pA', name: 'A' },
        { id: 'pB', name: 'B' },
      ],
      agents: [
        { id: 'a1', projectId: 'pA' },
        { id: 'b1', projectId: 'pB' },
        { id: 'b2', projectId: 'pB' },
      ],
      activeAgentId: 'a1',
      activeAgent: { id: 'a1', projectId: 'pA' },
      sessions: [{ id: 'sa1', name: 'A one' }],
      setActiveAgentId: vi.fn(),
      setActiveSessionId: vi.fn(),
      handleOpenHandoffSession: vi.fn(),
    };
    const navigation = { navigate: vi.fn() };
    let tree!: ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(
        React.createElement(CodePickSession, { navigation, projectId: 'pB' }),
      );
    });
    expect(getSessions.mock.calls.map((c) => c[0]).sort()).toEqual(['b1', 'b2']);
    const rows = tree.root.findAll((n: any) =>
      /^code-pick-s[ab]\d$/.test(String(n.props.testID || '')),
    );
    expect(rows.map((r: any) => r.props.testID)).toEqual(['code-pick-sb2', 'code-pick-sb1']);
    await act(async () => {
      rows[0].props.onPress();
    });
    expect(app.current.handleOpenHandoffSession).toHaveBeenCalledWith('b2', 'sb2');
    expect(navigation.navigate).toHaveBeenCalledWith(
      'SessionChanges',
      expect.objectContaining({ sessionId: 'sb2', projectId: 'pB' }),
    );
  });
});

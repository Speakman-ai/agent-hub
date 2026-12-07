import type { ReactTestRenderer } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

process.env.NODE_ENV = 'development';
const React = (await import('react')).default;
const TestRenderer = (await import('react-test-renderer')).default;

function nativeHost(name: string) {
  return ({ children, ...props }: any) => React.createElement(name, props, children);
}

const testState = vi.hoisted(() => ({
  orgs: null as any,
  handleSwitchOrg: vi.fn(),
}));

vi.mock('react-native', () => ({
  Pressable: nativeHost('Pressable'),
  StyleSheet: { create: (styles: any) => styles },
  Text: nativeHost('Text'),
  TouchableOpacity: nativeHost('TouchableOpacity'),
  View: nativeHost('View'),
}));
vi.mock('./HubIcon', () => ({ default: nativeHost('HubIcon') }));
vi.mock('../hooks/useGoogleChatAvailable', () => ({ useGoogleChatAvailable: () => false }));
vi.mock('../context/AppContext', () => ({
  useApp: () => ({ handleSwitchOrg: testState.handleSwitchOrg }),
}));
vi.mock('../utils/orgs', () => ({
  getOrgs: () => testState.orgs,
  getActiveOrg: () =>
    testState.orgs?.orgs.find((o: any) => o.id === testState.orgs.activeOrgId) ?? null,
}));

const { default: SimpleHomeNav } = await import('./SimpleHomeNav');

const server = (id: string, name: string, color: string) => ({
  id,
  name,
  color,
  mode: 'remote',
  remoteUrl: `https://${id}.example.com`,
});

function render() {
  let renderer!: ReactTestRenderer;
  TestRenderer.act(() => {
    renderer = TestRenderer.create(<SimpleHomeNav active="chats" onSelect={vi.fn()} />);
  });
  return renderer;
}

/** Top-level testIDs in render order, so placement can be asserted. */
function topLevelTestIds(renderer: ReactTestRenderer): string[] {
  const tree = renderer.toJSON();
  const nodes = Array.isArray(tree) ? tree : tree ? [tree] : [];
  return nodes.map((n: any) => n.props.testID);
}

describe('SimpleHomeNav', () => {
  beforeEach(() => {
    testState.handleSwitchOrg.mockReset().mockResolvedValue(undefined);
  });

  it('renders only the page selector, with no server switcher, even with several saved servers', () => {
    testState.orgs = {
      activeOrgId: 'b',
      orgs: [server('a', 'Acme', '#111'), server('b', 'Beta', '#222')],
    };
    const renderer = render();
    expect(topLevelTestIds(renderer)).toEqual(['simple-home-nav']);
    expect(renderer.root.findAllByProps({ testID: 'server-picker' })).toHaveLength(0);
    expect(renderer.root.findAllByProps({ testID: 'server-picker-toggle' })).toHaveLength(0);
    expect(testState.handleSwitchOrg).not.toHaveBeenCalled();
  });
});

import type { ReactTestRenderer } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

process.env.NODE_ENV = 'development';
const React = (await import('react')).default;
const TestRenderer = (await import('react-test-renderer')).default;

function nativeHost(name: string) {
  return ({ children, ...props }: any) => React.createElement(name, props, children);
}

const state = vi.hoisted(() => ({
  orgs: null as any,
  height: 800,
}));

vi.mock('react-native', () => ({
  Modal: nativeHost('Modal'),
  Pressable: nativeHost('Pressable'),
  ScrollView: nativeHost('ScrollView'),
  StyleSheet: { create: (styles: any) => styles, absoluteFill: {} },
  Text: nativeHost('Text'),
  View: nativeHost('View'),
  useWindowDimensions: () => ({ width: 800, height: state.height }),
}));
vi.mock('../theme/colors', () => ({ colors: new Proxy({}, { get: () => '#000' }) }));
vi.mock('../utils/orgs', () => ({
  getOrgs: () => state.orgs,
  getActiveOrg: () => state.orgs?.orgs.find((o: any) => o.id === state.orgs.activeOrgId) ?? null,
}));

const {
  default: ChannelsServerPicker,
  serverHost,
  sheetMaxHeight,
} = await import('./ChannelsServerPicker');

const PROD = { id: 'prod', name: 'Prod', color: '#111', remoteUrl: 'https://hub.example.com/' };
const LAN = { id: 'lan', name: 'LAN', color: '#222', remoteUrl: 'http://192.168.1.20:3051' };

async function render(onSwitchOrg: any) {
  let r!: ReactTestRenderer;
  await TestRenderer.act(async () => {
    r = TestRenderer.create(<ChannelsServerPicker onSwitchOrg={onSwitchOrg} />);
  });
  return r;
}
const byId = (r: ReactTestRenderer, testID: string) => r.root.findByProps({ testID });
const modalOpen = (r: ReactTestRenderer) => r.root.findByType('Modal' as any).props.visible;

describe('ChannelsServerPicker', () => {
  beforeEach(() => {
    state.orgs = { activeOrgId: 'prod', orgs: [PROD, LAN] };
    state.height = 800;
  });

  it('bounds the list to the window and scrolls every saved server', async () => {
    const many = Array.from({ length: 20 }, (_, i) => ({ id: `s${i}`, name: `S${i}` }));
    state.orgs = { activeOrgId: 's0', orgs: many };
    state.height = 360;
    const r = await render(vi.fn());
    const sheetStyle = [byId(r, 'channels-server-list').props.style].flat();
    expect(Object.assign({}, ...sheetStyle).maxHeight).toBe(360 - 96 - 24);
    const rows = r.root.findByType('ScrollView' as any);
    expect(rows.props.testID).toBe('channels-server-rows');
    expect(rows.findByProps({ testID: 'channels-server-s19' })).toBeTruthy();
    expect(sheetMaxHeight(100)).toBe(120);
  });

  it('renders nothing with a single saved server', async () => {
    state.orgs = { activeOrgId: 'prod', orgs: [PROD] };
    const r = await render(vi.fn());
    expect(r.toJSON()).toBeNull();
  });

  it('shows the active server and switches to another one', async () => {
    const onSwitchOrg = vi.fn(async () => true);
    const r = await render(onSwitchOrg);
    expect(JSON.stringify(r.toJSON())).toContain('Prod');
    await TestRenderer.act(async () => byId(r, 'channels-server-chip').props.onPress());
    expect(modalOpen(r)).toBe(true);
    await TestRenderer.act(async () => {
      byId(r, 'channels-server-lan').props.onPress();
      await Promise.resolve();
    });
    expect(onSwitchOrg).toHaveBeenCalledWith('lan');
    expect(modalOpen(r)).toBe(false);
  });

  it('closes without switching when the active server is picked', async () => {
    const onSwitchOrg = vi.fn();
    const r = await render(onSwitchOrg);
    await TestRenderer.act(async () => byId(r, 'channels-server-chip').props.onPress());
    await TestRenderer.act(async () => byId(r, 'channels-server-prod').props.onPress());
    expect(onSwitchOrg).not.toHaveBeenCalled();
    expect(modalOpen(r)).toBe(false);
  });

  it('shows hosts without scheme or trailing slash', () => {
    expect(serverHost('https://hub.example.com/')).toBe('hub.example.com');
    expect(serverHost('http://192.168.1.20:3051')).toBe('192.168.1.20:3051');
    expect(serverHost(null)).toBe('');
  });
});

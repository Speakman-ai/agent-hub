import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({
  StyleSheet: { create: (styles: any) => styles, hairlineWidth: 1 },
  ActivityIndicator: 'ActivityIndicator',
  Alert: { alert: vi.fn() },
  Text: 'Text',
  TextInput: 'TextInput',
  TouchableOpacity: 'TouchableOpacity',
  View: 'View',
}));
vi.mock('../../theme/colors', () => ({ colors: new Proxy({}, { get: () => '#000' }) }));
const api = vi.hoisted(() => ({
  getGoogleOAuthConfig: vi.fn(),
  putGoogleOAuthConfig: vi.fn(),
  deleteGoogleOAuthConfig: vi.fn(),
}));
vi.mock('../../utils/api', () => ({ api }));

// The production React build has no `act`; load the development one.
const originalNodeEnv = process.env.NODE_ENV;
process.env.NODE_ENV = 'development';
const React = await import('react');
const TestRenderer = (await import('react-test-renderer')).default;
const { default: GoogleOAuthConfigSection } = await import('./GoogleOAuthConfigSection');
process.env.NODE_ENV = originalNodeEnv;
const act = TestRenderer.act;

async function mount() {
  let renderer: any;
  await act(async () => {
    renderer = TestRenderer.create(React.createElement(GoogleOAuthConfigSection));
  });
  return renderer;
}

function text(renderer: any) {
  return JSON.stringify(renderer.toJSON());
}

beforeEach(() => {
  api.getGoogleOAuthConfig.mockReset();
  api.putGoogleOAuthConfig.mockReset();
});

describe('mobile GoogleOAuthConfigSection', () => {
  it('shows the configured client id, never a secret', async () => {
    api.getGoogleOAuthConfig.mockResolvedValue({ configured: true, clientId: 'abc.apps' });
    const r = await mount();
    expect(text(r)).toContain('abc.apps');
    expect(text(r)).not.toContain('Client secret');
  });

  it('saves a new client id and secret, then reloads', async () => {
    api.getGoogleOAuthConfig.mockResolvedValue({
      configured: false,
      redirectUri: 'https://hub/api/auth/google/callback',
    });
    api.putGoogleOAuthConfig.mockResolvedValue({ ok: true });
    const r = await mount();
    expect(text(r)).toContain('https://hub/api/auth/google/callback');
    const [id, secret] = r.root.findAllByType('TextInput');
    await act(async () => {
      id.props.onChangeText(' cid ');
      secret.props.onChangeText('sec');
    });
    const save = r.root
      .findAllByType('TouchableOpacity')
      .find((b: any) => b.findAllByType('Text').some((t: any) => t.props.children === 'Save'));
    await act(async () => {
      await save.props.onPress();
    });
    expect(api.putGoogleOAuthConfig).toHaveBeenCalledWith({ clientId: 'cid', clientSecret: 'sec' });
    expect(api.getGoogleOAuthConfig).toHaveBeenCalledTimes(2);
  });
});

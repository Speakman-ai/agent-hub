import type { ReactTestRenderer } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

process.env.NODE_ENV = 'development';
const React = (await import('react')).default;
const TestRenderer = (await import('react-test-renderer')).default;

function nativeHost(name: string) {
  return ({ children, ...props }: any) => React.createElement(name, props, children);
}

const testState = vi.hoisted(() => ({
  alert: vi.fn(),
  openURL: vi.fn(),
  copy: vi.fn(),
  approve: null as null | ((v: any) => void),
  api: {
    getGithubAuthStatus: vi.fn(),
    startGithubDeviceSignIn: vi.fn(),
    pollGithubDeviceSignIn: vi.fn(),
    getGithubCliLogin: vi.fn(),
    importGithubCliLogin: vi.fn(),
    connectGithubToken: vi.fn(),
    cancelGithubDeviceSignIn: vi.fn(),
    disconnectGithub: vi.fn(),
  },
}));

vi.mock('react-native', () => ({
  Alert: { alert: testState.alert },
  Linking: { openURL: testState.openURL },
  StyleSheet: { create: (styles: any) => styles },
  Text: nativeHost('Text'),
  TextInput: nativeHost('TextInput'),
  TouchableOpacity: nativeHost('TouchableOpacity'),
  View: nativeHost('View'),
}));
vi.mock('../../utils/api', () => ({ api: testState.api }));
vi.mock('../../utils/clipboard', () => ({ copyToClipboard: testState.copy }));
vi.mock('../../utils/oauthSignIn', () => ({ signInWithGithub: vi.fn() }));
vi.mock('@shared/utils/githubDeviceFlow', async (importOriginal) => ({
  ...((await importOriginal()) as object),
  waitForGithubDeviceApproval: () => new Promise((r) => (testState.approve = r)),
}));

const { default: GitHubSettingsSection } = await import('./GitHubSettingsSection');

async function flush() {
  await TestRenderer.act(async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  });
}

async function render() {
  let r!: ReactTestRenderer;
  await TestRenderer.act(async () => {
    r = TestRenderer.create(<GitHubSettingsSection />);
  });
  await flush();
  return r;
}

const allText = (r: ReactTestRenderer) =>
  r.root
    .findAllByType('Text' as any)
    .flatMap((t) => [].concat(t.props.children))
    .filter((c) => typeof c === 'string')
    .join(' | ');

function findButton(r: ReactTestRenderer, text: string) {
  return r.root.find(
    (n) =>
      (n.type as unknown) === 'TouchableOpacity' &&
      n.findAllByType('Text' as any).some((t) => [].concat(t.props.children).join('') === text),
  );
}

async function pressText(r: ReactTestRenderer, text: string) {
  const button = findButton(r, text);
  await TestRenderer.act(async () => {
    await button.props.onPress();
  });
}

describe('mobile GitHubSettingsSection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    testState.approve = null;
    testState.api.getGithubCliLogin.mockResolvedValue({ available: false, login: null });
  });

  it('signs in with the device flow and shows the code', async () => {
    testState.api.getGithubAuthStatus
      .mockResolvedValueOnce({ connected: false, deviceFlowAvailable: true })
      .mockResolvedValue({ connected: true, login: 'octocat' });
    testState.api.startGithubDeviceSignIn.mockResolvedValue({
      flowId: 'f1',
      userCode: 'ABCD-1234',
      verificationUri: 'https://github.com/login/device',
      expiresIn: 900,
      interval: 5,
    });
    const r = await render();

    let press: Promise<unknown> = Promise.resolve();
    await TestRenderer.act(async () => {
      press = findButton(r, 'Connect GitHub').props.onPress();
    });
    await flush();
    expect(allText(r)).toContain('ABCD-1234');

    await pressText(r, 'Copy code and open GitHub');
    expect(testState.copy).toHaveBeenCalledWith('ABCD-1234');
    expect(testState.openURL).toHaveBeenCalledWith('https://github.com/login/device');

    await TestRenderer.act(async () => {
      testState.approve!({ status: 'connected', login: 'octocat' });
      await press;
    });
    await flush();
    expect(allText(r)).toContain('Connected as octocat');
  });

  it("offers the computer's gh login when the server is the local app", async () => {
    testState.api.getGithubAuthStatus
      .mockResolvedValueOnce({ connected: false, ghCliImportAvailable: true })
      .mockResolvedValue({ connected: true, login: 'octocat' });
    testState.api.getGithubCliLogin.mockResolvedValue({ available: true, login: 'octocat' });
    testState.api.importGithubCliLogin.mockResolvedValue({ ok: true, login: 'octocat' });
    const r = await render();
    await flush();

    await pressText(r, 'Continue as @octocat');
    await flush();
    expect(testState.api.importGithubCliLogin).toHaveBeenCalled();
    expect(allText(r)).toContain('Connected as octocat');
  });

  it('falls back to pasting a token when no sign-in path is configured', async () => {
    testState.api.getGithubAuthStatus
      .mockResolvedValueOnce({
        connected: false,
        serverConfigured: false,
        deviceFlowAvailable: false,
        ghCliImportAvailable: false,
      })
      .mockResolvedValue({ connected: true, login: 'octocat' });
    testState.api.connectGithubToken.mockResolvedValue({ ok: true, login: 'octocat' });
    const r = await render();

    expect(allText(r)).not.toContain('Connect GitHub');
    const input = r.root.find((n) => n.props.testID === 'github-pat-input');
    await TestRenderer.act(async () => {
      input.props.onChangeText('ghp_secret');
    });
    await pressText(r, 'Save token');
    await flush();
    expect(testState.api.connectGithubToken).toHaveBeenCalledWith('ghp_secret');
    expect(allText(r)).toContain('Connected as octocat');
  });

  it('Cancel tells the server to drop the sign-in', async () => {
    testState.api.getGithubAuthStatus.mockResolvedValue({
      connected: false,
      deviceFlowAvailable: true,
    });
    testState.api.startGithubDeviceSignIn.mockResolvedValue({
      flowId: 'f1',
      userCode: 'ABCD-1234',
      verificationUri: 'https://github.com/login/device',
      expiresIn: 900,
      interval: 5,
    });
    testState.api.cancelGithubDeviceSignIn.mockResolvedValue({ ok: true });
    const r = await render();
    await TestRenderer.act(async () => {
      findButton(r, 'Connect GitHub').props.onPress();
    });
    await flush();
    await pressText(r, 'Cancel');
    expect(testState.api.cancelGithubDeviceSignIn).toHaveBeenCalledWith('f1');
    expect(allText(r)).not.toContain('ABCD-1234');
  });
});

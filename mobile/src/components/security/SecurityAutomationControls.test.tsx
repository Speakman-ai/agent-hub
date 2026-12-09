import type { ReactTestRenderer } from 'react-test-renderer';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { mergeProjectFields } from '../../utils/projectRecord';

vi.mock('react-native', () => ({
  StyleSheet: { create: (s: any) => s },
  TouchableOpacity: 'TouchableOpacity',
  Text: 'Text',
  View: 'View',
  Alert: { alert: vi.fn() },
}));
vi.mock('../../theme/colors', () => ({ colors: new Proxy({}, { get: () => '#000' }) }));
const updateProject = vi.fn();
vi.mock('../../utils/api', () => ({ api: { updateProject } }));

// A stand-in for AppContext's project list and its applyProjectUpdate.
let store: any[] = [];
const applyProjectUpdate = vi.fn((id: string, updated: unknown, keys: string[]) => {
  store = mergeProjectFields(store, id, updated, keys);
});
vi.mock('../../context/AppContext', () => ({ useApp: () => ({ applyProjectUpdate }) }));

const originalNodeEnv = process.env.NODE_ENV;
process.env.NODE_ENV = 'development';
const React = await import('react');
const TestRenderer = (await import('react-test-renderer')).default;
const { default: SecurityAutomationControls } = await import('./SecurityAutomationControls');
process.env.NODE_ENV = originalNodeEnv;
const act = TestRenderer.act;

async function mount() {
  let r!: ReactTestRenderer;
  await act(async () => {
    r = TestRenderer.create(<SecurityAutomationControls project={store[0]} projectId="p" />);
  });
  return r;
}

describe('SecurityAutomationControls (mobile)', () => {
  beforeEach(() => {
    updateProject.mockReset();
    applyProjectUpdate.mockClear();
    store = [{ id: 'p', gitHost: 'agenthub', securityScan: { schedule: 'weekly', onPush: false } }];
  });

  it('keeps a saved schedule after the control unmounts and mounts again', async () => {
    updateProject.mockImplementation(async (_id: string, body: any) => ({
      id: 'p',
      securityScan: { ...body.securityScan },
    }));
    let r = await mount();
    await act(async () => {
      await r.root.findByProps({ testID: 'security-schedule-daily' }).props.onPress();
    });
    expect(applyProjectUpdate).toHaveBeenCalledWith('p', expect.anything(), ['securityScan']);
    // Switching to a scanner chip unmounts the control; coming back mounts it
    // from the project in context.
    r.unmount();
    r = await mount();
    await act(async () => {
      await r.root.findByProps({ testID: 'security-onpush-toggle' }).props.onPress();
    });
    expect(updateProject).toHaveBeenLastCalledWith('p', {
      securityScan: { schedule: 'daily', onPush: true },
    });
    r.unmount();
  });

  it('keeps a saved auto-fix mode the same way', async () => {
    updateProject.mockImplementation(async (_id: string, body: any) => ({
      id: 'p',
      securityAutoPr: body.securityAutoPr,
    }));
    const r = await mount();
    const option = r.root.findByProps({ testID: 'security-autofix-mode-pr' });
    await act(async () => {
      await option.props.onPress();
    });
    expect(applyProjectUpdate).toHaveBeenCalledWith('p', expect.anything(), ['securityAutoPr']);
    r.unmount();
  });
});

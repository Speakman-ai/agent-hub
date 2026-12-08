import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({
  View: 'View',
  Text: 'Text',
  TouchableOpacity: 'TouchableOpacity',
  StyleSheet: { create: (styles: unknown) => styles },
}));
vi.mock('../theme/colors', () => ({ colors: new Proxy({}, { get: () => '#000' }) }));

const getEpicRunTarget = vi.hoisted(() => vi.fn());
const setEpicRunTarget = vi.hoisted(() => vi.fn());
vi.mock('../utils/api', () => ({ api: { getEpicRunTarget, setEpicRunTarget } }));

// The production React build has no `act`; load the development one.
const originalNodeEnv = process.env.NODE_ENV;
process.env.NODE_ENV = 'development';
const React = await import('react');
const TestRenderer = (await import('react-test-renderer')).default;
const { default: EpicRunTargetPicker } = await import('./EpicRunTargetPicker');
const { publishDesktopRunnerStatus } = await import('@shared/utils/desktopRunSession');
process.env.NODE_ENV = originalNodeEnv;
const act = TestRenderer.act;

const mac = { machineId: 'mac-1', machineName: 'Ana Mac', online: false, linked: null };

const mounted: ReturnType<typeof TestRenderer.create>[] = [];

async function mount() {
  let renderer!: ReturnType<typeof TestRenderer.create>;
  await act(async () => {
    renderer = TestRenderer.create(
      React.createElement(EpicRunTargetPicker, { projectId: 'p', epic: { id: 'e1' } }),
    );
  });
  mounted.push(renderer);
  return renderer;
}

describe('EpicRunTargetPicker (mobile)', () => {
  beforeEach(() => {
    getEpicRunTarget.mockReset();
    setEpicRunTarget.mockReset();
  });

  afterEach(async () => {
    // A mounted picker still reacts to runner status and would take the next test's mocks.
    await act(async () => {
      for (const r of mounted.splice(0)) r.unmount();
    });
  });

  it('shows the machine once the desktop app connects after an empty load', async () => {
    const empty = { target: { kind: 'cloud' }, wait: null, machines: [], canSetMachine: true };
    getEpicRunTarget
      .mockResolvedValueOnce(empty)
      .mockResolvedValue({ ...empty, machines: [{ ...mac, online: true }] });
    const renderer = await mount();
    expect(renderer.root.findAllByProps({ testID: 'epic-run-target-mac-1' })).toHaveLength(0);
    await act(async () => {
      publishDesktopRunnerStatus({
        type: 'desktop_runner_status',
        machineId: 'mac-1',
        machineName: 'Ana Mac',
        online: true,
      });
    });
    expect(getEpicRunTarget).toHaveBeenCalledTimes(2);
    expect(
      renderer.root.findAllByProps({ testID: 'epic-run-target-mac-1' }).length,
    ).toBeGreaterThan(0);
  });

  it("follows a teammate's epic between Cloud and another person's computer", async () => {
    const cloud = { target: { kind: 'cloud' }, wait: null, machines: [], canSetMachine: false };
    const theirs = {
      ...cloud,
      target: {
        kind: 'desktop',
        machineId: null,
        machineName: "another person's computer",
        userId: 'u2',
        otherPerson: true,
      },
    };
    const cloudEpic = { id: 'e1', run_target_machine_id: null };
    const theirEpic = {
      id: 'e1',
      run_target_machine_id: null,
      run_target_machine_name: "another person's computer",
      run_target_other_person: true,
    };
    getEpicRunTarget.mockResolvedValueOnce(cloud).mockResolvedValueOnce(theirs);
    let renderer!: ReturnType<typeof TestRenderer.create>;
    await act(async () => {
      renderer = TestRenderer.create(
        React.createElement(EpicRunTargetPicker, { projectId: 'p', epic: cloudEpic }),
      );
    });
    mounted.push(renderer);
    expect(renderer.root.findAllByProps({ testID: 'epic-run-target' })).toHaveLength(0);

    await act(async () => {
      renderer.update(
        React.createElement(EpicRunTargetPicker, { projectId: 'p', epic: theirEpic }),
      );
    });
    expect(getEpicRunTarget).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(renderer.toJSON())).toContain("another person's computer");

    getEpicRunTarget.mockResolvedValueOnce(cloud);
    await act(async () => {
      renderer.update(
        React.createElement(EpicRunTargetPicker, { projectId: 'p', epic: cloudEpic }),
      );
    });
    expect(getEpicRunTarget).toHaveBeenCalledTimes(3);
    expect(renderer.root.findAllByProps({ testID: 'epic-run-target' })).toHaveLength(0);
  });

  it('lists Cloud and the person’s machines and sets one', async () => {
    getEpicRunTarget.mockResolvedValue({
      target: { kind: 'cloud' },
      wait: null,
      machines: [mac],
      canSetMachine: true,
    });
    setEpicRunTarget.mockResolvedValue({
      target: { kind: 'desktop', machineId: 'mac-1', machineName: 'Ana Mac', userId: 'u1' },
      wait: 'Waiting for Ana Mac: it is offline.',
      machines: [mac],
      canSetMachine: true,
    });
    const renderer = await mount();
    const option = renderer.root.findByProps({ testID: 'epic-run-target-mac-1' });
    expect(option.findByType('Text' as never).props.children).toBe('Ana Mac (offline)');
    await act(async () => {
      await option.props.onPress();
    });
    expect(setEpicRunTarget).toHaveBeenCalledWith('p', 'e1', {
      kind: 'desktop',
      machineId: 'mac-1',
    });
    expect(JSON.stringify(renderer.toJSON())).toContain('Waiting for Ana Mac: it is offline.');
  });

  it('renders nothing for a cloud epic when the person has no machine', async () => {
    getEpicRunTarget.mockResolvedValue({
      target: { kind: 'cloud' },
      wait: null,
      machines: [],
      canSetMachine: true,
    });
    const renderer = await mount();
    expect(renderer.toJSON()).toBeNull();
  });

  it('keeps a saved target when a refresh started before the save resolves after it', async () => {
    const online = { ...mac, online: true };
    const stale = {
      target: { kind: 'cloud' },
      wait: null,
      machines: [online],
      canSetMachine: true,
    };
    let resolveStale!: (v: unknown) => void;
    getEpicRunTarget.mockResolvedValueOnce(stale).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveStale = resolve;
      }),
    );
    setEpicRunTarget.mockResolvedValue({
      target: { kind: 'desktop', machineId: 'mac-1', machineName: 'Ana Mac', userId: 'u1' },
      wait: null,
      machines: [online],
      canSetMachine: true,
    });
    const renderer = await mount();
    await act(async () => {
      publishDesktopRunnerStatus({
        type: 'desktop_runner_status',
        machineId: 'mac-1',
        machineName: 'Ana Mac',
        online: true,
      });
    });
    expect(getEpicRunTarget).toHaveBeenCalledTimes(2);
    await act(async () => {
      renderer.root.findByProps({ testID: 'epic-run-target-mac-1' }).props.onPress();
    });
    await act(async () => {
      resolveStale(stale);
    });
    const style = renderer.root.findByProps({ testID: 'epic-run-target-mac-1' }).props.style;
    expect(style[1]).toBeTruthy();
  });

  it("hides the previous epic's picker while the next epic loads", async () => {
    const online = { ...mac, online: true };
    let resolveB!: (v: unknown) => void;
    getEpicRunTarget
      .mockResolvedValueOnce({
        target: { kind: 'desktop', machineId: 'mac-1', machineName: 'Ana Mac', userId: 'u1' },
        wait: null,
        machines: [online],
        canSetMachine: true,
      })
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveB = resolve;
        }),
      );
    const renderer = await mount();
    expect(renderer.root.findAllByProps({ testID: 'epic-run-target' })).toHaveLength(1);
    await act(async () => {
      renderer.update(
        React.createElement(EpicRunTargetPicker, { projectId: 'p', epic: { id: 'e2' } }),
      );
    });
    expect(getEpicRunTarget).toHaveBeenLastCalledWith('p', 'e2');
    expect(renderer.root.findAllByProps({ testID: 'epic-run-target' })).toHaveLength(0);
    await act(async () => {
      resolveB({ target: { kind: 'cloud' }, wait: null, machines: [online], canSetMachine: false });
    });
    expect(renderer.root.findByProps({ testID: 'epic-run-target-mac-1' }).props.disabled).toBe(
      true,
    );
  });
});

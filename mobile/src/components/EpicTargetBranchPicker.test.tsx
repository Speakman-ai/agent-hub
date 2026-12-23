import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({
  View: 'View',
  Text: 'Text',
  TextInput: 'TextInput',
  TouchableOpacity: 'TouchableOpacity',
  StyleSheet: { create: (styles: unknown) => styles },
}));
vi.mock('../theme/colors', () => ({ colors: new Proxy({}, { get: () => '#000' }) }));

const getProjectBranches = vi.hoisted(() => vi.fn());
const updateEpic = vi.hoisted(() => vi.fn());
const createProjectBranch = vi.hoisted(() => vi.fn());
vi.mock('../utils/api', () => ({ api: { getProjectBranches, updateEpic, createProjectBranch } }));

// The production React build has no `act`; load the development one.
const originalNodeEnv = process.env.NODE_ENV;
process.env.NODE_ENV = 'development';
const React = await import('react');
const TestRenderer = (await import('react-test-renderer')).default;
const { default: EpicTargetBranchPicker } = await import('./EpicTargetBranchPicker');
process.env.NODE_ENV = originalNodeEnv;
const act = TestRenderer.act;

const mounted: ReturnType<typeof TestRenderer.create>[] = [];

async function mount(props: Record<string, unknown>) {
  let renderer!: ReturnType<typeof TestRenderer.create>;
  await act(async () => {
    renderer = TestRenderer.create(
      React.createElement(EpicTargetBranchPicker, { projectId: 'p', ...props } as any),
    );
  });
  mounted.push(renderer);
  return renderer;
}

const pill = (r: ReturnType<typeof TestRenderer.create>, id: string) =>
  r.root.findAll((n) => n.props.testID === `epic-target-branch-${id}` && !!n.props.onPress)[0]!;

describe('EpicTargetBranchPicker (mobile)', () => {
  beforeEach(() => {
    getProjectBranches.mockReset().mockResolvedValue({
      branches: [
        { name: 'main', isDefault: true },
        { name: 'feature/epic', isDefault: false },
      ],
    });
    updateEpic.mockReset();
    createProjectBranch.mockReset();
  });

  afterEach(async () => {
    await act(async () => {
      for (const r of mounted.splice(0)) r.unmount();
    });
  });

  it('defaults to the project default branch and saves a pick on the epic', async () => {
    updateEpic.mockResolvedValue({ id: 'e1', pr_base_branch: 'feature/epic' });
    const r = await mount({ epic: { id: 'e1', pr_base_branch: null } });
    const defaultPill = pill(r, 'default');
    expect(defaultPill.findByType('Text' as any).props.children).toBe('main (default)');
    // The selected pill carries the active style as its second entry.
    expect(defaultPill.props.style[1]).toBeTruthy();
    expect(pill(r, 'feature/epic').props.style[1]).toBe(false);
    await act(async () => {
      pill(r, 'feature/epic').props.onPress();
    });
    expect(updateEpic).toHaveBeenCalledWith('p', 'e1', { prBaseBranch: 'feature/epic' });
  });

  it('re-enables the picker after a save even if the refreshed epic never arrives', async () => {
    updateEpic.mockResolvedValue({ id: 'e1', pr_base_branch: 'feature/epic' });
    const r = await mount({ epic: { id: 'e1', pr_base_branch: null } });
    await act(async () => {
      pill(r, 'feature/epic').props.onPress();
    });
    expect(pill(r, 'feature/epic').props.disabled).toBe(false);
    expect(pill(r, 'feature/epic').props.style[1]).toBeTruthy();
    expect(pill(r, 'default').props.style[1]).toBe(false);
  });

  it('creates a branch and makes it the epic target', async () => {
    createProjectBranch.mockResolvedValue({ name: 'feature/new', from: 'main' });
    updateEpic.mockResolvedValue({ id: 'e1', pr_base_branch: 'feature/new' });
    const r = await mount({ epic: { id: 'e1', pr_base_branch: null } });
    await act(async () => {
      pill(r, 'create').props.onPress();
    });
    await act(async () => {
      r.root.findByProps({ testID: 'epic-target-branch-name' }).props.onChangeText('feature/new');
    });
    await act(async () => {
      pill(r, 'create-submit').props.onPress();
    });
    expect(createProjectBranch).toHaveBeenCalledWith('p', 'feature/new');
    expect(updateEpic).toHaveBeenCalledWith('p', 'e1', { prBaseBranch: 'feature/new' });
    expect(pill(r, 'feature/new').props.style[1]).toBeTruthy();
  });

  it('warns while cards are in flight', async () => {
    const r = await mount({
      epic: { id: 'e1', pr_base_branch: null },
      cards: [{ epic_id: 'e1', session_id: 's1', column_id: 'prog' }],
      columns: [{ id: 'prog', name: 'In Progress' }],
    });
    expect(
      r.root.findAllByProps({ testID: 'epic-target-branch-in-flight' }).length,
    ).toBeGreaterThan(0);
  });
});

import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GOALS_EXAMPLE_TEXTS,
  goalsExample,
  malformedGoalsExample,
} from '../../../../shared/utils/projectGoals.testkit';

process.env.NODE_ENV = 'development';

vi.mock('react-native', () => ({
  AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
  StyleSheet: { create: (s: any) => s },
  Text: 'Text',
  TextInput: 'TextInput',
  TouchableOpacity: 'TouchableOpacity',
  View: 'View',
}));
vi.mock('../../theme/colors', () => ({ colors: new Proxy({}, { get: () => '#000' }) }));
const api = vi.hoisted(() => ({
  getProjectGoals: vi.fn(),
  saveProjectGoals: vi.fn(),
  enterGoalValue: vi.fn(),
}));
vi.mock('../../utils/api', () => ({ api }));

const React = await import('react');
const { default: TestRenderer, act } = await import('react-test-renderer');
const { default: ProjectGoalsSection } = await import('./ProjectGoalsSection');

const session = { id: 's1', agent_id: 'dev' };
const opened = vi.fn();

beforeEach(() => {
  vi.resetAllMocks();
  api.getProjectGoals.mockResolvedValue(goalsExample());
  api.saveProjectGoals.mockResolvedValue({ session });
  api.enterGoalValue.mockResolvedValue({});
});

async function mount(project: any = { id: 'p1', autonomy: { enabled: true } }) {
  let tree!: any;
  await act(async () => {
    tree = TestRenderer.create(
      React.createElement(ProjectGoalsSection, { project, revision: 1, onSessionStarted: opened }),
    );
  });
  const find = (testID: string) =>
    tree.root.findAll((n: any) => typeof n.type === 'string' && n.props.testID === testID)[0];
  const text = (testID: string) => {
    const read = (n: any): string =>
      typeof n === 'string' ? n : (n?.children ?? []).map(read).join(' ');
    return read(find(testID));
  };
  const press = (testID: string) => act(async () => find(testID).props.onPress());
  const type = (testID: string, value: string) =>
    act(async () => find(testID).props.onChangeText(value));
  return { tree, find, text, press, type };
}

describe('ProjectGoalsSection', () => {
  it('shows and loads nothing for a project created without the option', async () => {
    const { tree } = await mount({ id: 'plain' });
    expect(tree.toJSON()).toBeNull();
    expect(api.getProjectGoals).not.toHaveBeenCalled();
  });

  it('shows the same parts, values and read times as web', async () => {
    const { text } = await mount();
    for (const [id, texts] of GOALS_EXAMPLE_TEXTS) {
      for (const part of texts) expect(text(id)).toContain(part);
    }
  });

  it('shows why a file could not be parsed, and repairs its text', async () => {
    api.getProjectGoals.mockResolvedValue(malformedGoalsExample());
    const { text, press, type } = await mount();
    expect(text('goals-parse-error')).toContain('must is missing');
    await press('goals-edit');
    await type('goals-input-file', 'repaired');
    await press('goals-save');
    expect(api.saveProjectGoals).toHaveBeenCalledWith('p1', { version: 'v2', content: 'repaired' });
  });

  it('saves an edit with a new measure, and opens its session', async () => {
    const { find, press, type } = await mount();
    await press('goals-edit');
    await type('goals-input-must', 'Work offline.');
    await press('goals-add-measure');
    expect(find('goals-add-measure')).toBeUndefined();
    await type('goals-measure-name-4', 'Paying traders');
    await press('goals-measure-source-4-entered_number');
    await type('goals-measure-unit-4', 'people');
    await press('goals-remove-measure-0');
    await press('goals-save');
    const { goals } = goalsExample().document!;
    expect(api.saveProjectGoals).toHaveBeenCalledWith('p1', {
      version: 'v1',
      goals: {
        ...goals,
        must: 'Work offline.',
        measures: [
          ...goals!.measures.slice(1),
          {
            ...{ id: 'paying_traders', name: 'Paying traders' },
            ...{ source: 'entered_number', unit: 'people' },
          },
        ],
      },
    });
    expect(opened).toHaveBeenCalledWith(session);
    expect(find('goals-form')).toBeUndefined();
  });

  it('saves a typed number, and shows a User nothing to change', async () => {
    const { find, press, type } = await mount();
    await type('goal-number-traders', '42');
    await press('goal-enter-traders');
    expect(api.enterGoalValue).toHaveBeenCalledWith('p1', 'traders', 42);
    expect(find('goal-number-traders').props.value).toBe('');

    api.getProjectGoals.mockResolvedValue(goalsExample({ canEdit: false }));
    const user = await mount();
    expect(user.text('goals-read-only')).toContain('Only an Admin or Owner');
    expect(user.tree.root.findAllByType('TouchableOpacity')).toEqual([]);
    expect(user.tree.root.findAllByType('TextInput')).toEqual([]);
  });
});

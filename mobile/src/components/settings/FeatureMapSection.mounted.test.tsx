/**
 * FeatureMapSection mounted with react-test-renderer: loads the map, prefills
 * an example when the file is missing, and shows a save's validation error.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({
  ActivityIndicator: 'ActivityIndicator',
  StyleSheet: { create: (s: any) => s },
  Text: 'Text',
  TextInput: 'TextInput',
  TouchableOpacity: 'TouchableOpacity',
  View: 'View',
}));

const getFeatureMap = vi.fn();
const saveFeatureMap = vi.fn();
vi.mock('../../utils/api', () => ({ api: { getFeatureMap, saveFeatureMap } }));

const originalNodeEnv = process.env.NODE_ENV;
process.env.NODE_ENV = 'development';
const React = await import('react');
const TestRenderer = (await import('react-test-renderer')).default;
const { act } = await import('react-test-renderer');
const { default: FeatureMapSection } = await import('./FeatureMapSection');
process.env.NODE_ENV = originalNodeEnv;

const textOf = (node: any): string =>
  node
    .findAllByType('Text')
    .map((t: any) => [].concat(t.props.children).join(''))
    .join(' ');

async function mount() {
  let tree: any;
  await act(async () => {
    tree = TestRenderer.create(<FeatureMapSection projectId="p1" />);
  });
  await act(async () => {});
  return tree;
}

describe('FeatureMapSection', () => {
  beforeEach(() => {
    getFeatureMap.mockReset();
    saveFeatureMap.mockReset();
  });

  it('lists parsed features and shows a 400 validation error with its line', async () => {
    const content = 'version: 1\nfeatures:\n  - id: board\n';
    getFeatureMap.mockResolvedValue({
      project_id: 'p1',
      path: '.agent-hub/features.yaml',
      exists: true,
      content,
      features: [
        {
          id: 'board',
          name: 'Kanban board',
          aliases: [],
          description: null,
          route: '/board',
          steps: [],
          proof: [],
          paths: [],
        },
      ],
      error: null,
    });
    saveFeatureMap.mockRejectedValue(
      Object.assign(new Error('400: steps must be a list'), {
        status: 400,
        body: {
          error: 'feature_map_invalid',
          message: 'steps must be a list',
          line: 4,
          path: 'features.0.steps',
        },
      }),
    );
    const tree = await mount();
    const entry = tree.root.findByProps({ testID: 'feature-map-entry-board' });
    expect(textOf(entry)).toContain('Kanban board');
    expect(textOf(entry)).toContain('/board');

    const edited = `${content}    steps: nope\n`;
    await act(async () => {
      tree.root.findByProps({ testID: 'feature-map-content' }).props.onChangeText(edited);
    });
    await act(async () => {
      tree.root.findByProps({ testID: 'feature-map-save' }).props.onPress();
    });

    expect(saveFeatureMap).toHaveBeenCalledWith('p1', edited);
    const error = tree.root.findByProps({ testID: 'feature-map-error' });
    expect(textOf(error)).toBe('steps must be a list (line 4, at features.0.steps)');
    tree.unmount();
  });

  it('prefills an example when the file does not exist and saves it', async () => {
    getFeatureMap.mockResolvedValue({
      project_id: 'p1',
      path: '.agent-hub/features.yaml',
      exists: false,
      content: null,
      features: [],
      error: null,
    });
    saveFeatureMap.mockResolvedValue({ ok: true, project_id: 'p1', features: [] });
    const tree = await mount();
    const input = tree.root.findByProps({ testID: 'feature-map-content' });
    expect(input.props.value).toContain('version: 1');
    expect(input.props.value).toContain('proof:');
    expect(tree.root.findByProps({ testID: 'feature-map-save' }).props.disabled).toBe(false);

    await act(async () => {
      tree.root.findByProps({ testID: 'feature-map-save' }).props.onPress();
    });
    expect(saveFeatureMap).toHaveBeenCalledWith('p1', input.props.value);
    expect(tree.root.findAllByProps({ testID: 'feature-map-error' })).toHaveLength(0);
    expect(textOf(tree.root)).toContain('Commit it');
    tree.unmount();
  });
});

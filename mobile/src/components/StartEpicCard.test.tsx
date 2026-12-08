import type { ReactTestRenderer } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

process.env.NODE_ENV = 'development';
const React = (await import('react')).default;
const { default: TestRenderer, act } = await import('react-test-renderer');

vi.mock('react-native', () => ({
  ActivityIndicator: 'ActivityIndicator',
  StyleSheet: { create: (styles: unknown) => styles },
  Text: 'Text',
  TouchableOpacity: 'TouchableOpacity',
  View: 'View',
}));
const api = vi.hoisted(() => ({ getSession: vi.fn(), startSessionEpic: vi.fn() }));
vi.mock('../utils/api', () => ({ api }));
const appState = vi.hoisted(() => ({ sessions: [] as any[] }));
vi.mock('../context/AppContext', () => ({ useApp: () => appState }));

const { default: StartEpicCard } = await import('./StartEpicCard');

const ask = {
  askId: 'start-epic',
  questions: [
    {
      question: 'Start the epic?',
      header: 'Start epic',
      multiSelect: false,
      options: [
        { label: 'Start the epic', description: '' },
        { label: 'Keep planning', description: '' },
      ],
    },
  ],
};
const planning = { id: 's1', session_mode: 'scoping', epic_planning: 1, linked_epic_id: 'e1' };

function textOf(tree: ReactTestRenderer): string {
  return JSON.stringify(tree.toJSON());
}

describe('StartEpicCard (mobile)', () => {
  beforeEach(() => {
    api.getSession.mockReset().mockResolvedValue(planning);
    api.startSessionEpic.mockReset();
    appState.sessions = [];
  });

  it('starts the epic through the server and shows it running', async () => {
    api.startSessionEpic.mockResolvedValue({ session: { ...planning, epic_planning: 0 } });
    const onSubmit = vi.fn();
    let tree!: ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(<StartEpicCard sessionId="s1" ask={ask} onSubmit={onSubmit} />);
    });

    await act(async () => {
      tree.root.findByProps({ testID: 'start-epic-button' }).props.onPress();
    });

    expect(api.startSessionEpic).toHaveBeenCalledWith('s1');
    expect(onSubmit).not.toHaveBeenCalled();
    expect(textOf(tree)).toContain('Epic running');
  });

  it('shows why the epic did not start', async () => {
    api.startSessionEpic.mockRejectedValue(new Error('Add a phase before starting'));
    let tree!: ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(<StartEpicCard sessionId="s1" ask={ask} onSubmit={vi.fn()} />);
    });
    await act(async () => {
      tree.root.findByProps({ testID: 'start-epic-button' }).props.onPress();
    });
    expect(textOf(tree)).toContain('Add a phase before starting');
  });

  it('sends Keep planning as a normal picker answer', async () => {
    const onSubmit = vi.fn();
    let tree!: ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(<StartEpicCard sessionId="s1" ask={ask} onSubmit={onSubmit} />);
    });
    act(() => {
      tree.root.findByProps({ testID: 'keep-planning-button' }).props.onPress();
    });
    expect(onSubmit.mock.calls[0][0]).toContain('"Start the epic?": "Keep planning"');
  });

  it('follows starts and pauses made outside the card', async () => {
    let tree!: ReactTestRenderer;
    const render = () => <StartEpicCard sessionId="s1" ask={ask} onSubmit={vi.fn()} />;
    await act(async () => {
      tree = TestRenderer.create(render());
    });
    expect(textOf(tree)).toContain('Epic ready to start');

    appState.sessions = [{ ...planning, epic_planning: 0 }];
    await act(async () => {
      tree.update(render());
    });
    expect(textOf(tree)).toContain('Epic running');

    appState.sessions = [{ ...planning, epic_planning: 1 }];
    await act(async () => {
      tree.update(render());
    });
    expect(tree.root.findAllByProps({ testID: 'start-epic-button' })).toHaveLength(1);
  });

  it('ignores a session load that finishes after the epic started', async () => {
    let resolveGet!: (row: unknown) => void;
    api.getSession.mockReturnValue(
      new Promise((resolve) => {
        resolveGet = resolve;
      }),
    );
    api.startSessionEpic.mockResolvedValue({ session: { ...planning, epic_planning: 0 } });
    let tree!: ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(<StartEpicCard sessionId="s1" ask={ask} onSubmit={vi.fn()} />);
    });
    await act(async () => {
      tree.root.findByProps({ testID: 'start-epic-button' }).props.onPress();
    });
    await act(async () => {
      resolveGet(planning);
    });
    expect(textOf(tree)).toContain('Epic running');
  });

  it('lets the fresh load replace a stale cached row', async () => {
    appState.sessions = [planning];
    api.getSession.mockResolvedValue({ ...planning, epic_planning: 0 });
    let tree!: ReactTestRenderer;
    await act(async () => {
      tree = TestRenderer.create(<StartEpicCard sessionId="s1" ask={ask} onSubmit={vi.fn()} />);
    });
    expect(textOf(tree)).toContain('Epic running');
  });
});

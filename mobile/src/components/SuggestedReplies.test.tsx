import type { ReactTestRenderer } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';

process.env.NODE_ENV = 'development';
const React = (await import('react')).default;
const { default: TestRenderer, act } = await import('react-test-renderer');

vi.mock('react-native', () => ({
  ScrollView: 'ScrollView',
  StyleSheet: { create: (styles: unknown) => styles },
  Text: 'Text',
  TouchableOpacity: 'TouchableOpacity',
}));

const { default: SuggestedReplies } = await import('./SuggestedReplies');

function render(replies: string[], onPick = vi.fn()) {
  let renderer!: ReactTestRenderer;
  act(() => {
    renderer = TestRenderer.create(<SuggestedReplies replies={replies} onPick={onPick} />);
  });
  return { renderer, onPick };
}

describe('SuggestedReplies (mobile)', () => {
  it('renders a chip per reply and sends the tapped one', () => {
    const { renderer, onPick } = render(['Yes', 'No', 'Not now']);
    const chips = renderer.root.findAll(
      (n) => n.props.testID === 'suggested-reply' && typeof n.type === 'string',
    );
    expect(chips.map((c) => c.props.accessibilityLabel)).toEqual(['Yes', 'No', 'Not now']);
    act(() => chips[1].props.onPress());
    expect(onPick).toHaveBeenCalledWith('No');
  });

  it('renders nothing without replies', () => {
    const { renderer } = render([]);
    expect(renderer.toJSON()).toBeNull();
  });
});

void React;

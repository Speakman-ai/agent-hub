import { describe, expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({
  ScrollView: 'ScrollView',
  StyleSheet: { create: (s: any) => s },
}));

const originalNodeEnv = process.env.NODE_ENV;
process.env.NODE_ENV = 'development';
const React = await import('react');
const { act, default: TestRenderer } = await import('react-test-renderer');
const SessionActionsMenuSheet = (await import('./SessionActionsMenuSheet')).default;
process.env.NODE_ENV = originalNodeEnv;

describe('SessionActionsMenuSheet', () => {
  it('renders the expanded Actions menu in a height-bounded scroll view', () => {
    let renderer: any;
    act(() => {
      renderer = TestRenderer.create(
        React.createElement(SessionActionsMenuSheet, null, React.createElement('Row')),
      );
    });
    const scroll = renderer.root.findByType('ScrollView');
    expect(scroll.props.style).toMatchObject({ maxHeight: '40%', flexGrow: 0 });
    expect(scroll.props.testID).toBe('mobile-session-actions-menu');
    expect(scroll.findAllByType('Row')).toHaveLength(1);
  });
});

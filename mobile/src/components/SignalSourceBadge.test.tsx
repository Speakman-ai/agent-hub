import { expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({
  StyleSheet: { create: (s: any) => s },
  Text: 'Text',
  View: 'View',
}));

const originalNodeEnv = process.env.NODE_ENV;
process.env.NODE_ENV = 'development';
const React = await import('react');
const { default: TestRenderer, act } = await import('react-test-renderer');
const { default: SignalSourceBadge } = await import('./SignalSourceBadge');
process.env.NODE_ENV = originalNodeEnv;

it.each([
  ['log_issue', 'Log issue'],
  ['bug_report', 'Bug report'],
  ['infra_alert', 'Infra alert'],
  [null, null],
  [undefined, null],
  ['something_else', null],
])('shows the source %s as %s', (source, label) => {
  let view: any;
  act(() => {
    view = TestRenderer.create(<SignalSourceBadge source={source} />);
  });
  const shown = view.toJSON();
  expect(shown && view.root.findByType('Text').props.children).toBe(label);
  act(() => view.unmount());
});

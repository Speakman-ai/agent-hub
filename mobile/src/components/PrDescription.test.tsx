import type { ReactTestRenderer } from 'react-test-renderer';
import { expect, it, vi } from 'vitest';

process.env.NODE_ENV = 'development';
const React = (await import('react')).default;
const { default: TestRenderer, act } = await import('react-test-renderer');
vi.mock('react-native', () => ({ Text: 'Text' }));
const { default: PrDescription } = await import('./PrDescription');

it('opens the QA results a pull request links to, and leaves the rest as written', () => {
  const onOpenQa = vi.fn();
  const body = [
    'See [the docs](https://example.com/docs).',
    'Watch video: [first try](/projects/shop/qa?plan=p&run=r1), [second try](https://hub.test/projects/shop/qa?plan=p&run=r2)',
    '[other](/projects/else/qa?plan=p&run=r3)',
  ].join('\n');
  let tree!: ReactTestRenderer;
  act(() => {
    tree = TestRenderer.create(<PrDescription body={body} projectId="shop" onOpenQa={onOpenQa} />);
  });
  const links = tree.root.findAll((n) => n.props.accessibilityRole === 'link');
  expect(links.map((n) => n.children.join(''))).toEqual(['first try', 'second try']);
  for (const link of links) link.props.onPress();
  expect(onOpenQa.mock.calls.map(([to]) => to.runId)).toEqual(['r1', 'r2']);
  const text = JSON.stringify(tree.toJSON());
  expect(text).toContain('[the docs](https://example.com/docs)');
  expect(text).toContain('[other](/projects/else/qa?plan=p&run=r3)');
});

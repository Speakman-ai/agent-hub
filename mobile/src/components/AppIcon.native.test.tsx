import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../utils/appIconLucide', () => ({
  resolveAppLucideIcon: (name: string) => (name === 'menu' ? 'MenuIcon' : null),
}));

(globalThis as any).__DEV__ = true;
const originalNodeEnv = process.env.NODE_ENV;
process.env.NODE_ENV = 'development';
const React = await import('react');
const TestRenderer = (await import('react-test-renderer')).default;
const { default: AppIcon } = await import('./AppIcon.native');
process.env.NODE_ENV = originalNodeEnv;

function render(name: string) {
  TestRenderer.act(() => {
    TestRenderer.create(React.createElement(AppIcon, { name }));
  });
}

describe('AppIcon (native)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('warns once per unmapped name no matter how often it renders', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (let i = 0; i < 5; i += 1) {
      render('not-a-real-icon');
      render('another-missing-icon');
    }
    const appIconWarnings = warn.mock.calls.filter((c) => String(c[0]).startsWith('[AppIcon]'));
    expect(appIconWarnings).toEqual([
      ['[AppIcon] no Lucide mapping for "not-a-real-icon"'],
      ['[AppIcon] no Lucide mapping for "another-missing-icon"'],
    ]);
  });

  it('does not warn for a mapped name', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    render('menu');
    expect(warn.mock.calls.filter((c) => String(c[0]).startsWith('[AppIcon]'))).toEqual([]);
  });
});

import { describe, expect, it } from 'vitest';
import resolveConfig from 'tailwindcss/resolveConfig';
import tailwindConfig from '../../tailwind.config.js';
import { TOP_BAR_ACTIONS_SHOWN, topBarActionsQuery } from './topBarActions';

const screens = resolveConfig(tailwindConfig as any).theme.screens as Record<string, string>;

describe('top bar actions breakpoints', () => {
  it.each([
    ['desktop', true],
    ['web', false],
  ] as const)('%s query matches the width its class shows the slot at', (key, desktop) => {
    const prefix = TOP_BAR_ACTIONS_SHOWN[key].split(':')[0];
    expect(topBarActionsQuery(desktop)).toBe(`(min-width: ${screens[prefix]})`);
  });
});

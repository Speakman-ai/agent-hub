import { describe, it, expect } from 'vitest';
import { sessionPanelsBarChips } from './sessionPanelsBar';

const base = { simple: false, consult: false, hubSession: false, terminalElsewhere: null };

describe('sessionPanelsBarChips', () => {
  it('is empty while no panel is open', () => {
    expect(sessionPanelsBarChips({ ...base, open: {} })).toEqual([]);
  });

  it('does not show for the SideBar sheet alone', () => {
    expect(sessionPanelsBarChips({ ...base, open: { sidebar: true } })).toEqual([]);
  });

  it('lists every full-mode panel once one is open, marking the open ones', () => {
    const chips = sessionPanelsBarChips({ ...base, open: { browser: true, preview: true } });
    expect(chips.map((c) => c.key)).toEqual([
      'timeline',
      'terminal',
      'browser',
      'preview',
      'context',
      'sidebar',
    ]);
    expect(chips.filter((c) => c.open).map((c) => c.key)).toEqual(['browser', 'preview']);
  });

  it('uses the simple-mode panel set', () => {
    const chips = sessionPanelsBarChips({ ...base, simple: true, open: { artifacts: true } });
    expect(chips.map((c) => c.key)).toEqual(['artifacts', 'browser', 'context', 'sidebar']);
  });

  it('drops the terminal in consult sessions', () => {
    const chips = sessionPanelsBarChips({ ...base, consult: true, open: { timeline: true } });
    expect(chips.some((c) => c.key === 'terminal')).toBe(false);
  });

  it('disables the terminal when its shell runs on another machine', () => {
    const chips = sessionPanelsBarChips({
      ...base,
      terminalElsewhere: 'runs on Mac',
      open: { terminal: true, browser: true },
    });
    expect(chips.find((c) => c.key === 'terminal')).toMatchObject({ open: false, disabled: true });
  });

  it('leaves the terminal out entirely when it is turned off', () => {
    const chips = sessionPanelsBarChips({
      ...base,
      terminalAvailable: false,
      open: { terminal: true, browser: true },
    });
    expect(chips.length).toBeGreaterThan(0);
    expect(chips.some((c) => c.key === 'terminal')).toBe(false);
  });

  it('is empty in the full-mode Hub session', () => {
    expect(sessionPanelsBarChips({ ...base, hubSession: true, open: { browser: true } })).toEqual(
      [],
    );
  });
});

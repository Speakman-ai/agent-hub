import { beforeEach, describe, expect, it } from 'vitest';
import {
  MAX_TERMINAL_PANE_CHOICES,
  TERMINAL_PANE_CHOICES_KEY,
  readTerminalPaneChoice,
  writeTerminalPaneChoice,
} from './terminalPanePrefs';

describe('terminalPanePrefs', () => {
  beforeEach(() => window.localStorage.clear());

  it('returns null when nothing was chosen', () => {
    expect(readTerminalPaneChoice('s1')).toBeNull();
    expect(readTerminalPaneChoice(null)).toBeNull();
  });

  it('round-trips a close and a reopen per session', () => {
    writeTerminalPaneChoice('s1', false);
    writeTerminalPaneChoice('s2', true);
    expect(readTerminalPaneChoice('s1')).toBe(false);
    expect(readTerminalPaneChoice('s2')).toBe(true);
    writeTerminalPaneChoice('s1', true);
    expect(readTerminalPaneChoice('s1')).toBe(true);
  });

  it('keeps only the most recently written sessions', () => {
    for (let i = 0; i < MAX_TERMINAL_PANE_CHOICES + 5; i++) {
      writeTerminalPaneChoice(`s-${i}`, false);
    }
    // Rewriting an old entry moves it to the end so it is not pruned next.
    writeTerminalPaneChoice('s-5', true);
    writeTerminalPaneChoice('s-new', false);
    const stored = JSON.parse(window.localStorage.getItem(TERMINAL_PANE_CHOICES_KEY)!);
    expect(Object.keys(stored)).toHaveLength(MAX_TERMINAL_PANE_CHOICES);
    expect(readTerminalPaneChoice('s-0')).toBeNull();
    expect(readTerminalPaneChoice('s-5')).toBe(true);
    expect(readTerminalPaneChoice('s-new')).toBe(false);
  });

  it('ignores corrupt storage', () => {
    window.localStorage.setItem(TERMINAL_PANE_CHOICES_KEY, '{not json');
    expect(readTerminalPaneChoice('s1')).toBeNull();
    writeTerminalPaneChoice('s1', false);
    expect(readTerminalPaneChoice('s1')).toBe(false);
  });
});

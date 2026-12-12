import { describe, expect, it, vi } from 'vitest';
import { EDITOR_SIDEBAR_REVEALED_KEY, revealEditorSidebar } from './editor-sidebar.js';

function memento(initial: Record<string, unknown> = {}) {
  const state = { ...initial };
  return {
    get: (key: string) => state[key],
    update: vi.fn(async (key: string, value: unknown) => {
      state[key] = value;
    }),
  };
}

describe('revealEditorSidebar', () => {
  it('shows the Session view on the first open only, then leaves the last pick alone', async () => {
    const seen = memento();
    const revealSessionView = vi.fn(async () => undefined);
    const deps = { setting: () => 'editor', seen, revealSessionView };
    expect(await revealEditorSidebar(deps)).toBe(true);
    expect(revealSessionView).toHaveBeenCalledTimes(1);
    expect(seen.update).toHaveBeenCalledWith(EDITOR_SIDEBAR_REVEALED_KEY, true);
    // A later open of the same workspace (a reload) does not force it again.
    expect(await revealEditorSidebar(deps)).toBe(false);
    expect(revealSessionView).toHaveBeenCalledTimes(1);
  });

  it('does not force it on a workspace whose first open already happened', async () => {
    const revealSessionView = vi.fn(async () => undefined);
    expect(
      await revealEditorSidebar({
        setting: () => 'editor',
        seen: memento({ [EDITOR_SIDEBAR_REVEALED_KEY]: true }),
        revealSessionView,
      }),
    ).toBe(false);
    expect(revealSessionView).not.toHaveBeenCalled();
  });

  it('leaves a Hub window alone', async () => {
    const revealSessionView = vi.fn(async () => undefined);
    expect(
      await revealEditorSidebar({ setting: () => 'hub', seen: memento(), revealSessionView }),
    ).toBe(false);
    expect(
      await revealEditorSidebar({ setting: () => undefined, seen: memento(), revealSessionView }),
    ).toBe(false);
    expect(revealSessionView).not.toHaveBeenCalled();
  });
});

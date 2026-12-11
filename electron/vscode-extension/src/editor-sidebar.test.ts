import { describe, expect, it, vi } from 'vitest';
import {
  EDITOR_SIDEBAR_REVEALED_KEY,
  REVEAL_EXPLORER_COMMAND,
  revealEditorSidebar,
} from './editor-sidebar.js';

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
  it('reveals the Explorer once in a window set to the editor sidebar', async () => {
    const seen = memento();
    const executeCommand = vi.fn(async () => undefined);
    const deps = { setting: () => 'editor', seen, executeCommand };
    expect(await revealEditorSidebar(deps)).toBe(true);
    expect(executeCommand).toHaveBeenCalledWith(REVEAL_EXPLORER_COMMAND);
    expect(seen.update).toHaveBeenCalledWith(EDITOR_SIDEBAR_REVEALED_KEY, true);
    expect(await revealEditorSidebar(deps)).toBe(false);
    expect(executeCommand).toHaveBeenCalledTimes(1);
  });

  it('leaves a Hub window alone', async () => {
    const executeCommand = vi.fn(async () => undefined);
    expect(
      await revealEditorSidebar({ setting: () => 'hub', seen: memento(), executeCommand }),
    ).toBe(false);
    expect(
      await revealEditorSidebar({ setting: () => undefined, seen: memento(), executeCommand }),
    ).toBe(false);
    expect(executeCommand).not.toHaveBeenCalled();
  });
});

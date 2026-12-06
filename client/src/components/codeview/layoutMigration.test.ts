import { afterEach, describe, expect, it, vi } from 'vitest';
import { CODE_VIEW_LAYOUT_KEY, readCodeViewLayout } from './codeViewModel';

afterEach(() => {
  localStorage.clear();
  delete window.electronAPI;
});
function desktop(width: unknown) {
  const migrated = vi.fn();
  window.electronAPI = {
    codeView: { legacyChatWidth: width, chatLayoutMigrated: migrated },
  } as never;
  return migrated;
}
describe('native panel width migration', () => {
  it('persists the old width as chat layout before acknowledging cleanup', () => {
    const done = desktop(512);
    expect(readCodeViewLayout().width).toBe(512);
    expect(JSON.parse(localStorage.getItem(CODE_VIEW_LAYOUT_KEY)!)).toEqual({
      side: 'right',
      width: 512,
      collapsed: false,
    });
    expect(done).toHaveBeenCalledOnce();
  });
  it('keeps an existing chat layout, including its side and collapsed state', () => {
    const done = desktop(512);
    const layout = { side: 'left', width: 620, collapsed: true };
    localStorage.setItem(CODE_VIEW_LAYOUT_KEY, JSON.stringify(layout));
    expect(readCodeViewLayout()).toEqual(layout);
    expect(done).toHaveBeenCalledOnce();
  });
  it('leaves the native source available if storage cannot persist', () => {
    const done = desktop(512);
    const storage = {
      getItem: () => null,
      setItem: () => {
        throw new Error('full');
      },
    } as unknown as Storage;
    expect(readCodeViewLayout(storage).width).toBe(512);
    expect(done).not.toHaveBeenCalled();
  });
});

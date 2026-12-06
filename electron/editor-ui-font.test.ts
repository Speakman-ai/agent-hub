import { EventEmitter } from 'events';
import { fonts } from '../shared/designTokens.js';
import { EDITOR_UI_FONT_CSS, applyEditorUiFont } from './editor-ui-font.js';

class FakeContents extends EventEmitter {
  destroyed = false;
  insertCSS = vi.fn(async (_css: string) => 'key');
  isDestroyed() {
    return this.destroyed;
  }
}

describe('editor UI font', () => {
  it("sets the app's sans stack on the workbench", () => {
    expect(EDITOR_UI_FONT_CSS).toBe(`.monaco-workbench { font-family: ${fonts.sans} !important; }`);
  });

  it('injects it on every load, and not into a closed view', () => {
    const wc = new FakeContents();
    applyEditorUiFont(wc);
    expect(wc.insertCSS).not.toHaveBeenCalled();
    wc.emit('dom-ready');
    wc.emit('dom-ready');
    expect(wc.insertCSS).toHaveBeenCalledTimes(2);
    expect(wc.insertCSS).toHaveBeenCalledWith(EDITOR_UI_FONT_CSS);
    wc.destroyed = true;
    wc.emit('dom-ready');
    expect(wc.insertCSS).toHaveBeenCalledTimes(2);
  });

  it('ignores a failed injection', async () => {
    const wc = new FakeContents();
    wc.insertCSS.mockRejectedValueOnce(new Error('gone'));
    applyEditorUiFont(wc);
    expect(() => wc.emit('dom-ready')).not.toThrow();
    await Promise.resolve();
  });
});

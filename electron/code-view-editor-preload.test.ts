import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
const source = readFileSync(new URL('./code-view-editor-preload.cjs', import.meta.url), 'utf8');
it('reports text focus, clearing for terminal, sidebar and window blur', async () => {
  const dom = new JSDOM(
    '<div class="editor-instance"><div class="monaco-editor"><textarea id="text"></textarea></div></div><input id="terminal"><div class="monaco-editor"><input id="search"></div>',
  );
  const { document } = dom.window;
  let focused = true;
  vi.spyOn(document, 'hasFocus').mockImplementation(() => focused);
  const send = vi.fn();
  new Function('require', 'document', 'window', source)(
    () => ({ ipcRenderer: { send } }),
    document,
    dom.window,
  );
  document.getElementById('text')!.focus();
  expect(send).toHaveBeenLastCalledWith('code-view:text-focus', true);
  document.getElementById('terminal')!.focus();
  expect(send).toHaveBeenLastCalledWith('code-view:text-focus', false);
  document.getElementById('text')!.focus();
  document.getElementById('search')!.focus();
  expect(send).toHaveBeenLastCalledWith('code-view:text-focus', false);
  document.getElementById('text')!.focus();
  focused = false;
  dom.window.dispatchEvent(new dom.window.Event('blur'));
  expect(send).toHaveBeenLastCalledWith('code-view:text-focus', false);
  focused = true;
  dom.window.dispatchEvent(new dom.window.Event('focus'));
  expect(send).toHaveBeenLastCalledWith('code-view:text-focus', true);
  await Promise.resolve();
  dom.window.close();
});

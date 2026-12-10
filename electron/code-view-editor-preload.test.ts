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

describe('the Browser editor tab probe', () => {
  const ours =
    'https://e.test/webview/index.html?id=1&extensionId=agent-hub.agent-hub&purpose=webviewView';
  const theirs =
    'https://e.test/webview/index.html?id=2&extensionId=vscode.markdown-language-features';

  function load(body: string) {
    const dom = new JSDOM(body, { url: 'https://e.test/' });
    const send = vi.fn();
    new Function('require', 'document', 'window', source)(
      () => ({ ipcRenderer: { send } }),
      dom.window.document,
      dom.window,
    );
    const place = (id: string, r: { x: number; y: number; width: number; height: number }) => {
      const el = dom.window.document.getElementById(id)!;
      el.getBoundingClientRect = () =>
        ({
          left: r.x,
          top: r.y,
          width: r.width,
          height: r.height,
          right: r.x + r.width,
          bottom: r.y + r.height,
        }) as DOMRect;
    };
    const report = () => {
      dom.window.dispatchEvent(new dom.window.Event('resize'));
      return send.mock.calls.filter((c) => c[0] === 'code-view:browser-tab').at(-1)?.[1];
    };
    return { dom, place, report };
  }

  it("reports the extension's webview rectangle and ignores other webviews", () => {
    const { dom, place, report } = load(
      `<iframe id="md" src="${theirs}"></iframe><iframe id="tab" src="${ours}"></iframe>`,
    );
    place('md', { x: 0, y: 35, width: 400, height: 600 });
    place('tab', { x: 400.4, y: 35, width: 599.6, height: 600 });
    expect(report()).toEqual({ rect: { x: 400, y: 35, width: 600, height: 600 }, covered: false });
    dom.window.close();
  });

  it('reports no rectangle while the tab is in the background', () => {
    const { dom, place, report } = load(
      `<div id="wrap" style="visibility: hidden"><iframe id="tab" src="${ours}"></iframe></div>`,
    );
    place('tab', { x: 0, y: 35, width: 600, height: 600 });
    expect(report()).toEqual({ rect: null, covered: false });
    dom.window.document.getElementById('wrap')!.style.visibility = 'visible';
    expect(report()).toEqual({ rect: { x: 0, y: 35, width: 600, height: 600 }, covered: false });
    dom.window.close();
  });

  it('marks the tab covered while quick open overlaps it, and not while it is hidden', () => {
    const { dom, place, report } = load(
      `<iframe id="tab" src="${ours}"></iframe><div id="qi" class="quick-input-widget"></div>`,
    );
    place('tab', { x: 300, y: 35, width: 700, height: 600 });
    place('qi', { x: 200, y: 40, width: 500, height: 300 });
    expect(report()).toMatchObject({ covered: true });
    dom.window.document.getElementById('qi')!.style.display = 'none';
    expect(report()).toMatchObject({ covered: false });
    dom.window.close();
  });

  it('marks the tab covered for the whole of an editor tab drag, so the drop reaches the editor', () => {
    const { dom, place, report } = load(
      `<div id="strip"><div id="t" class="tab" draggable="true"></div></div><iframe id="tab" src="${ours}"></iframe>`,
    );
    place('tab', { x: 300, y: 35, width: 700, height: 600 });
    expect(report()).toMatchObject({ covered: false });
    const t = dom.window.document.getElementById('t')!;
    const ev = (type: string, init: Record<string, unknown> = {}) =>
      new dom.window.Event(type, { bubbles: true, ...init });
    t.dispatchEvent(ev('dragstart'));
    expect(report()).toMatchObject({ covered: true });
    dom.window.document.getElementById('tab')!.dispatchEvent(ev('dragenter'));
    expect(report()).toMatchObject({ covered: true });
    t.dispatchEvent(ev('dragend'));
    expect(report()).toMatchObject({ covered: false });
    // A file dragged in from the desktop and dropped.
    dom.window.document.body.dispatchEvent(ev('dragenter'));
    expect(report()).toMatchObject({ covered: true });
    dom.window.document.body.dispatchEvent(ev('drop'));
    expect(report()).toMatchObject({ covered: false });
    dom.window.close();
  });

  it('marks the tab covered while a menu bar dropdown overlaps it', () => {
    const { dom, place, report } = load(
      `<iframe id="tab" src="${ours}"></iframe>
       <div class="menubar"><div class="menubar-menu-button">View
         <div id="dd" class="menubar-menu-items-holder"><div class="monaco-menu"></div></div>
       </div></div>`,
    );
    place('tab', { x: 0, y: 35, width: 1000, height: 600 });
    place('dd', { x: 40, y: 30, width: 260, height: 400 });
    expect(report()).toMatchObject({ covered: true });
    // VS Code removes the holder when the menu closes.
    dom.window.document.getElementById('dd')!.remove();
    expect(report()).toMatchObject({ covered: false });
    dom.window.close();
  });
});

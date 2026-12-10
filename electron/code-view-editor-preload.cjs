// Isolated preload for the hosted editor. No Node API is exposed to the page.
// VS Code retains activeTextEditor when its terminal or sidebar takes focus.
// Native pane focus alone therefore cannot say whether text editor items apply.
const { ipcRenderer } = require('electron');
let last;
function reportTextFocus() {
  const editor = document.activeElement?.closest('.monaco-editor');
  const focused = document.hasFocus() && !!editor?.closest('.editor-instance');
  if (focused === last) return;
  last = focused;
  ipcRenderer.send('code-view:text-focus', focused);
}
document.addEventListener('focusin', reportTextFocus);
document.addEventListener('focusout', () => queueMicrotask(reportTextFocus));
window.addEventListener('focus', reportTextFocus);
window.addEventListener('blur', reportTextFocus);
document.addEventListener('DOMContentLoaded', reportTextFocus);

// Where the Agent Hub extension's Browser editor tab is on the page, so main
// can lay the debug browser over it. Its webview is the only iframe VS Code
// loads with this extension's id. `covered` is set while a quick input, menu
// (context or menu bar), dialog of the editor overlaps it, and during any drag in the editor (an
// editor tab, an Explorer file, a file from the desktop): a native view would
// hide those widgets and take the drop, including the tab's own split targets.
const BROWSER_TAB_EXTENSION_ID = 'agent-hub.agent-hub';
const EDITOR_OVERLAYS = [
  '.quick-input-widget',
  '.context-view .monaco-menu',
  // Menu bar dropdowns (View > Toggle Editor Menu) mount outside the context view.
  '.menubar-menu-items-holder',
  '.monaco-dialog-modal-block',
  '.monaco-dialog-box',
];
function shown(el) {
  if (typeof el.checkVisibility === 'function') {
    return el.checkVisibility({ checkVisibilityCSS: true, opacityProperty: true });
  }
  for (let node = el; node && node.nodeType === 1; node = node.parentElement) {
    const style = window.getComputedStyle(node);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
      return false;
    }
  }
  return true;
}
function isBrowserTabFrame(frame) {
  try {
    const id = new URL(frame.getAttribute('src') || '', window.location.href).searchParams.get(
      'extensionId',
    );
    return (id || '').toLowerCase() === BROWSER_TAB_EXTENSION_ID;
  } catch {
    return false;
  }
}
function probeBrowserTab() {
  let rect = null;
  for (const frame of document.querySelectorAll('iframe')) {
    if (!isBrowserTabFrame(frame) || !shown(frame)) continue;
    const r = frame.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) continue;
    rect = {
      x: Math.round(r.left),
      y: Math.round(r.top),
      width: Math.round(r.width),
      height: Math.round(r.height),
    };
    break;
  }
  let covered = dragging;
  if (rect && !covered) {
    for (const el of document.querySelectorAll(EDITOR_OVERLAYS.join(','))) {
      const o = el.getBoundingClientRect();
      const overlaps =
        o.left < rect.x + rect.width &&
        rect.x < o.right &&
        o.top < rect.y + rect.height &&
        rect.y < o.bottom;
      if (overlaps && o.width > 0 && o.height > 0 && shown(el)) {
        covered = true;
        break;
      }
    }
  }
  return { rect, covered };
}
let dragging = false;
let lastTab = '';
function reportBrowserTab() {
  const tab = probeBrowserTab();
  const key = JSON.stringify(tab);
  if (key === lastTab) return;
  lastTab = key;
  ipcRenderer.send('code-view:browser-tab', tab);
}
// Reported at once, so the page is off the editor before the pointer reaches it.
function setDragging(next) {
  if (dragging === next) return;
  dragging = next;
  reportBrowserTab();
}
document.addEventListener('dragstart', () => setDragging(true), true);
document.addEventListener('dragenter', () => setDragging(true), true);
document.addEventListener('dragend', () => setDragging(false), true);
document.addEventListener('drop', () => setDragging(false), true);
// A drag from outside that leaves the page again never ends inside it.
document.addEventListener(
  'dragleave',
  (event) => {
    if (!event.relatedTarget) setDragging(false);
  },
  true,
);
// VS Code moves the webview with its own layout, so poll rather than observe.
window.setInterval(reportBrowserTab, 80);
window.addEventListener('resize', reportBrowserTab);
document.addEventListener('DOMContentLoaded', reportBrowserTab);

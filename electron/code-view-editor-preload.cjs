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

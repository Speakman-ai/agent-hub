// This isolated, sandboxed page has no app API. It only reports pointer drags.
const { ipcRenderer } = require('electron');
let pointer = null;
const send = (phase, event) =>
  ipcRenderer.send('code-mode-divider:input', {
    phase,
    x: event.screenX,
    y: event.screenY,
  });
ipcRenderer.on('code-mode-divider:state', (_event, state) => {
  if (!state.dragging && pointer !== null) {
    const captured = pointer;
    pointer = null;
    if (document.body.hasPointerCapture(captured)) document.body.releasePointerCapture(captured);
  }
  document.body.dataset.axis = state.axis;
  document.body.dataset.dragging = String(state.dragging);
  const line = document.getElementById('line');
  Object.assign(line.style, {
    left: `${state.line.x}px`,
    top: `${state.line.y}px`,
    width: `${state.line.width}px`,
    height: `${state.line.height}px`,
  });
});
window.addEventListener('DOMContentLoaded', () => {
  document.body.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || pointer !== null) return;
    event.preventDefault();
    pointer = event.pointerId;
    document.body.setPointerCapture(pointer);
    send('start', event);
  });
  document.body.addEventListener('pointermove', (event) => {
    if (event.pointerId === pointer) send('move', event);
  });
  const finish = (event, phase) => {
    if (event.pointerId !== pointer) return;
    pointer = null;
    send(phase, event);
  };
  document.body.addEventListener('pointerup', (event) => finish(event, 'end'));
  document.body.addEventListener('pointercancel', (event) => finish(event, 'cancel'));
  document.body.addEventListener('lostpointercapture', (event) => finish(event, 'cancel'));
  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && pointer !== null) {
      pointer = null;
      ipcRenderer.send('code-mode-divider:input', { phase: 'cancel' });
    }
  });
});

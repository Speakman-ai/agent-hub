import { createFilesController } from './code-view-files-ipc.js';
import type { CodeViewState } from './code-view-host.js';
const ref = { hubUrl: 'https://hub.test', projectId: 'p', sessionId: 's' };
const state = {
  path: 'src/a.ts',
  dirty: true,
  line: 1,
  column: 1,
  language: 'typescript',
  problems: 2,
};
function setup() {
  const host: CodeViewState = {
    shown: { ...ref, status: { state: 'ready' } },
    visible: true,
    loaded: [{ ...ref, status: { state: 'ready' } }],
  };
  const send = vi.fn();
  const runCommand = vi.fn(async () => ({ ok: true as const }));
  const controller = createFilesController({
    state: () => host,
    folder: () => null,
    send,
    runCommand,
    shell: { trashItem: vi.fn(), showItemInFolder: vi.fn(), copy: vi.fn() },
  });
  return { host, send, runCommand, controller };
}
it('refuses another project, Hub or unloaded session even with the same session id', async () => {
  const { controller, send } = setup();
  for (const other of [
    { ...ref, projectId: 'other' },
    { ...ref, hubUrl: 'https://other.test' },
    { ...ref, sessionId: 'other' },
  ]) {
    expect(await controller.request(other, { op: 'state' })).toMatchObject({ ok: false });
    controller.editorState(other, state);
  }
  expect(send).not.toHaveBeenCalled();
});
it('scopes and replays editor state, discarding it when the session closes', async () => {
  const { controller, send, host } = setup();
  controller.editorState(ref, state);
  expect(send).toHaveBeenCalledWith('code-view:editor-state', { ...ref, state });
  expect(await controller.request(ref, { op: 'state' })).toEqual({ ok: true, state });
  host.loaded = [];
  host.shown = null;
  controller.reconcile();
  host.loaded = [{ ...ref, status: { state: 'ready' } }];
  expect(await controller.request(ref, { op: 'state' })).toEqual({ ok: true, state: null });
});
it('allows popup actions while an overlay hides the native view, but refuses background sessions', async () => {
  const { controller, host, runCommand } = setup();
  host.visible = false;
  expect(await controller.request(ref, { op: 'sidebar', view: 'search', visible: true })).toEqual({
    ok: true,
  });
  expect(runCommand).toHaveBeenCalledWith('s', 'workbench.view.search');
  await controller.request(ref, { op: 'sidebar', view: 'search', visible: false });
  expect(runCommand).toHaveBeenCalledWith('s', 'workbench.action.closeSidebar');
  host.shown = { ...ref, sessionId: 'other', status: { state: 'ready' } };
  expect(
    await controller.request(ref, { op: 'sidebar', view: 'scm', visible: true }),
  ).toMatchObject({ ok: false });
});
it('does not turn Files IPC into a general editor command runner', async () => {
  const { controller, runCommand } = setup();
  expect(
    await controller.request(ref, { op: 'sidebar', view: 'arbitrary', visible: true }),
  ).toMatchObject({ ok: false });
  expect(runCommand).not.toHaveBeenCalled();
});

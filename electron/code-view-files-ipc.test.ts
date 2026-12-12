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
it('routes only known status actions for the selected loaded session', async () => {
  const { controller, host, runCommand } = setup();
  for (const [action, command] of Object.entries({
    language: 'workbench.action.editor.changeLanguageMode',
    indentation: 'editor.action.indentation',
    problems: 'workbench.actions.view.problems',
    toggleTab: 'agentHub.completions.toggle',
    tabOptions: 'agentHub.completions.menu',
  })) {
    expect(await controller.request(ref, { op: 'statusAction', action })).toEqual({ ok: true });
    expect(runCommand).toHaveBeenLastCalledWith(ref.sessionId, command);
  }
  runCommand.mockClear();
  for (const action of ['constructor', 'toString', 'arbitrary', 'workbench.action.openSettings'])
    expect(await controller.request(ref, { op: 'statusAction', action })).toMatchObject({
      ok: false,
    });
  host.shown = null;
  expect(await controller.request(ref, { op: 'statusAction', action: 'language' })).toMatchObject({
    ok: false,
  });
  expect(runCommand).not.toHaveBeenCalled();
});
it('separates text focus from the retained tab, including heartbeats and snapshot reads', async () => {
  const { controller, send } = setup();
  controller.editorState(ref, { ...state, focused: true });
  controller.editorFocus(ref, false);
  expect(send).toHaveBeenLastCalledWith('code-view:editor-state', {
    ...ref,
    state: { ...state, focused: false },
  });
  controller.editorState(ref, { ...state, focused: true, line: 5 });
  expect(await controller.request(ref, { op: 'state' })).toMatchObject({
    state: { path: state.path, focused: false, line: 5 },
  });
  controller.editorFocus({ ...ref, projectId: 'other' }, true);
  expect(await controller.request(ref, { op: 'state' })).toMatchObject({
    state: { focused: false },
  });
  controller.editorFocus(ref, true);
  expect(await controller.request(ref, { op: 'state' })).toMatchObject({
    state: { focused: true },
  });
});

it('validates diff requests and hands them to the editor for the shown session only', async () => {
  const openDiff = vi.fn(async () => ({ ok: true as const }));
  const host: CodeViewState = {
    shown: { ...ref, status: { state: 'ready' } },
    visible: true,
    loaded: [{ ...ref, status: { state: 'ready' } }],
  };
  const controller = createFilesController({
    state: () => host,
    folder: () => null,
    send: vi.fn(),
    runCommand: vi.fn(async () => ({ ok: true as const })),
    openDiff,
    shell: { trashItem: vi.fn(), showItemInFolder: vi.fn(), copy: vi.fn() },
  });
  const base = 'c'.repeat(40);
  expect(await controller.request(ref, { op: 'diff', path: 'a.ts', base })).toEqual({ ok: true });
  expect(openDiff).toHaveBeenCalledWith('s', { path: 'a.ts', base });
  expect(await controller.request(ref, { op: 'diff', path: 'a.ts', base: 'HEAD' })).toMatchObject({
    ok: false,
  });
  expect(
    await controller.request(ref, { op: 'diff', path: 'a.ts', base, head: 'main' }),
  ).toMatchObject({ ok: false });
  host.shown = { ...ref, sessionId: 'other', status: { state: 'ready' } };
  expect(await controller.request(ref, { op: 'diff', path: 'a.ts', base })).toMatchObject({
    ok: false,
  });
  expect(openDiff).toHaveBeenCalledTimes(1);
});

it('answers a diff request without an editor that can show diffs', async () => {
  const { controller } = setup();
  expect(await controller.request(ref, { op: 'diff', path: 'a.ts', base: 'c'.repeat(40) })).toEqual(
    { ok: false, error: 'This editor cannot show diffs.' },
  );
});
it('opens the editor walkthrough through its allowlisted extension command', async () => {
  const { controller, runCommand } = setup();
  expect(await controller.request(ref, { op: 'walkthrough' })).toEqual({ ok: true });
  expect(runCommand).toHaveBeenCalledWith('s', 'agentHub.openGettingStarted');
});

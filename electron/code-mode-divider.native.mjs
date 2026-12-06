/** Real native hit-testing regression. Run: xvfb-run -a node electron/code-mode-divider.native.mjs
 * Requires the installed Electron binary and Python's system X11/XTest libraries.
 * OS mouse events are essential: page.mouse/sendInputEvent bypass native view hit testing.
 */
import { _electron as electron } from '@playwright/test';
import { build } from 'esbuild';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';

const root = path.dirname(fileURLToPath(import.meta.url));
const temp = await mkdtemp(path.join(tmpdir(), 'native-divider-'));
let app;
try {
  await build({
    stdin: {
      contents: `
      import { app, BrowserWindow, WebContentsView } from 'electron';
      import { createNativeDivider } from './code-mode-divider.ts';
      app.whenReady().then(async () => {
      const win = new BrowserWindow({width:900,height:600,show:true,frame:false});
      const panes = [new WebContentsView(), new WebContentsView()];
      const results = {starts:0,ends:[],clicks:0};
      for (const pane of panes) {
        win.contentView.addChildView(pane);
        pane.webContents.on('before-mouse-event', (_, event) => {if(event.type==='mouseDown')results.clicks++;});
        await pane.webContents.loadURL('data:text/html,<body style="background:%23111827">Native pane</body>');
      }
      const target = createNativeDivider({container:win.contentView,start(){results.starts++;for(const p of panes)p.setVisible(false)},end(size){results.ends.push(size);for(const p of panes)p.setVisible(true);target.raise()},log:console.error});
      function place(axis) {
        if(axis==='x') {panes[0].setBounds({x:0,y:0,width:450,height:600});panes[1].setBounds({x:451,y:0,width:449,height:600});}
        else {panes[0].setBounds({x:0,y:0,width:900,height:300});panes[1].setBounds({x:0,y:301,width:900,height:299});}
        target.update({axis,rect:axis==='x'?{x:450,y:0,width:1,height:600}:{x:0,y:300,width:900,height:1},size:axis==='x'?449:299,surface:{width:900,height:600}});
      }
      place('x'); win.focus();
      Object.assign(globalThis,{fixture:{win,panes,target,place,results}});
      });
    `,
      resolveDir: root,
      sourcefile: 'native-divider-fixture.ts',
      loader: 'ts',
    },
    bundle: true,
    platform: 'node',
    format: 'esm',
    external: ['electron'],
    define: {
      'import.meta.url': JSON.stringify(
        pathToFileURL(path.join(root, 'code-mode-divider.ts')).href,
      ),
    },
    outfile: path.join(temp, 'main.mjs'),
  });
  app = await electron.launch({
    args: ['--no-sandbox', path.join(temp, 'main.mjs')],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '' },
  });
  const pointer = (x, y, button = 'move') =>
    execFileSync('python3', [
      '-c',
      `
import ctypes,sys
x=ctypes.CDLL('libX11.so.6'); t=ctypes.CDLL('libXtst.so.6')
x.XOpenDisplay.restype=ctypes.c_void_p
x.XFlush.argtypes=[ctypes.c_void_p]
t.XTestFakeMotionEvent.argtypes=[ctypes.c_void_p,ctypes.c_int,ctypes.c_int,ctypes.c_int,ctypes.c_ulong]
t.XTestFakeKeyEvent.argtypes=[ctypes.c_void_p,ctypes.c_uint,ctypes.c_int,ctypes.c_ulong]
t.XTestFakeButtonEvent.argtypes=[ctypes.c_void_p,ctypes.c_uint,ctypes.c_int,ctypes.c_ulong]
d=x.XOpenDisplay(None)
if not d: raise RuntimeError('No X display')
t.XTestFakeMotionEvent(d,-1,int(sys.argv[1]),int(sys.argv[2]),0)
if sys.argv[3]=='escape':
 t.XTestFakeKeyEvent(d,9,1,0); t.XTestFakeKeyEvent(d,9,0,0)
elif sys.argv[3]!='move': t.XTestFakeButtonEvent(d,1,sys.argv[3]=='down',0)
x.XFlush(d)
`,
      String(x),
      String(y),
      button,
    ]);
  const waitFor = async (check) => {
    const deadline = Date.now() + 5000;
    while (!(await app.evaluate(check))) {
      if (Date.now() > deadline) throw new Error('Native pointer condition timed out');
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  };
  await waitFor(() => !!globalThis.fixture);
  // Wait for the native divider renderer, not just BrowserWindow ready.
  await waitFor(({ webContents }) =>
    webContents
      .getAllWebContents()
      .some((w) => w.getURL().startsWith('data:text/html;charset') && !w.isLoading()),
  );
  // Sensitivity check: the same target under native views cannot intercept the pointer.
  const originBefore = await app.evaluate(() => {
    const f = globalThis.fixture;
    for (const p of f.panes) f.win.contentView.addChildView(p);
    return f.win.getContentBounds();
  });
  pointer(originBefore.x + 448, originBefore.y + 450, 'down');
  pointer(originBefore.x + 448, originBefore.y + 450, 'up');
  await waitFor(() => globalThis.fixture.results.clicks === 1);
  assert.equal(await app.evaluate(() => globalThis.fixture.results.starts), 0);
  for (const axis of ['x', 'y']) {
    await app.evaluate((_, axis) => globalThis.fixture.place(axis), axis);
    const origin = await app.evaluate(() => globalThis.fixture.win.getContentBounds());
    for (const offset of [-2, 2]) {
      // Reproduce a tab attachment before every drag, including after a previous drag.
      await app.evaluate(() => {
        const f = globalThis.fixture;
        f.win.contentView.addChildView(f.panes[1]);
        f.target.raise();
      });
      const before = await app.evaluate(() => structuredClone(globalThis.fixture.results));
      const x = origin.x + (axis === 'x' ? 450 + offset : 700);
      const y = origin.y + (axis === 'y' ? 300 + offset : 450);
      pointer(x, y, 'down');
      await waitFor(
        () => globalThis.fixture.results.starts > globalThis.fixture.results.ends.length,
      );
      pointer(x + (axis === 'x' ? 40 : 0), y + (axis === 'y' ? 40 : 0), 'move');
      pointer(x + (axis === 'x' ? 40 : 0), y + (axis === 'y' ? 40 : 0), 'up');
      await waitFor(
        () => globalThis.fixture.results.starts === globalThis.fixture.results.ends.length,
      );
      const after = await app.evaluate(() => structuredClone(globalThis.fixture.results));
      assert.equal(after.starts, before.starts + 1);
      assert.equal(after.clicks, before.clicks, 'Pointer leaked to a native page');
      assert.equal(
        after.ends.at(-1),
        (axis === 'x' ? 449 : 299) - 40,
        'Drag did not retain pointer capture',
      );
    }
  }
  // Escape cancels without a saved size; another real drag still starts afterwards.
  await app.evaluate(() => globalThis.fixture.place('x'));
  const origin = await app.evaluate(() => globalThis.fixture.win.getContentBounds());
  for (const cancel of [true, false]) {
    pointer(origin.x + 448, origin.y + 450, 'down');
    await waitFor(() => globalThis.fixture.results.starts > globalThis.fixture.results.ends.length);
    if (cancel) pointer(origin.x + 448, origin.y + 450, 'escape');
    pointer(origin.x + 448, origin.y + 450, 'up');
    await waitFor(
      () => globalThis.fixture.results.starts === globalThis.fixture.results.ends.length,
    );
    assert.equal(
      await app.evaluate(() => globalThis.fixture.results.ends.at(-1)),
      cancel ? null : 449,
    );
  }
  console.log(
    'PASS: native editor/browser mounted; both sides of each 7px target start and finish drags with no page clicks.',
  );
  await app.evaluate(() => {
    const f = globalThis.fixture;
    f.target.dispose();
    for (const p of f.panes) p.webContents.close();
    f.win.close();
  });
} finally {
  await app?.close();
  await rm(temp, { recursive: true, force: true });
}

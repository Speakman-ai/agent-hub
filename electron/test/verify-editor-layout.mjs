// Opt-in integration verification against the published ah3 archive. Starts
// code-server and Chromium only; never starts an agent CLI. Run from repo root
// after npm run build:vscode-extension. Keeps screenshots and reports in /tmp.
/* global indexedDB */
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
const repo = process.cwd();
const { chromium } = await import(`${repo}/node_modules/playwright/index.mjs`);
const { createCodeServerRuntime, readBundledExtension } = await import(
  `${repo}/electron/code-server-runtime.ts`
);
const { codeModeWorkspaceContent, codeModeWorkspaceUrl } = await import(
  `${repo}/electron/code-mode-workspace.ts`
);
const { createEditorLayouts } = await import(`${repo}/electron/editor-layout.ts`);
const { editorLayoutPage } = await import(`${repo}/electron/editor-layout-page.cjs`);
const archive = process.argv[2];
if (!archive || process.platform !== 'linux' || process.arch !== 'x64')
  throw new Error(
    'Usage (Linux x64): node --import tsx electron/test/verify-editor-layout.mjs /path/to/code-server-4.146.0-ah3-linux-amd64.tar.gz',
  );
const { CODE_SERVER_ASSETS, CODE_SERVER_VERSION } = await import(
  `${repo}/electron/code-server-release.ts`
);
assert.equal(CODE_SERVER_VERSION, '4.146.0-ah3');
const digest = createHash('sha256');
for await (const chunk of fs.createReadStream(archive)) digest.update(chunk);
assert.equal(digest.digest('hex'), CODE_SERVER_ASSETS['linux-x64'].sha256);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-layout-verification-'));
console.log('Verification artifacts:', root);
const install = path.join(root, CODE_SERVER_VERSION);
fs.mkdirSync(install);
execFileSync('tar', ['-xzf', path.resolve(archive), '-C', install, '--strip-components=1']);
fs.writeFileSync(
  path.join(install, '.agent-hub-sha256'),
  CODE_SERVER_ASSETS['linux-x64'].sha256 + '\n',
);
const work = path.join(root, 'work');
fs.mkdirSync(work, { recursive: true });
let runtime;
function newRuntime() {
  return createCodeServerRuntime({
    rootDir: root,
    extension: readBundledExtension(path.join(repo, 'electron/vscode-extension/dist')),
  });
}
runtime = newRuntime();
let layouts = createEditorLayouts(path.join(root, 'layout.json'), console.log);
const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
const ctx = await browser.newContext({
  viewport: { width: 1400, height: 900 },
  screen: { width: 1600, height: 1000 },
});
const opened = [];
let counter = 0;
const report = [];
const script = (x) => `(${editorLayoutPage.toString()})(${JSON.stringify(x)})`;
async function open(id, seed) {
  const ins = await runtime.startCodeServer({ folder: work });
  await ctx.addCookies([{ ...ins.cookie, url: ins.origin }]);
  const ws = path.join(root, `w-${++counter}.code-workspace`);
  fs.writeFileSync(ws, codeModeWorkspaceContent(work, {}));
  const url = codeModeWorkspaceUrl(ins.origin, ws);
  const page = await ctx.newPage();
  page.on('pageerror', (e) =>
    fs.appendFileSync(path.join(root, 'browser-errors.log'), String(e) + '\n'),
  );
  if (seed) {
    await page.goto(ins.origin + '/healthz');
    const target = await page.evaluate(script({ op: 'read', url }));
    await page.evaluate(
      async ({ target, seed }) => {
        for (const [dbName, values] of [
          [target.workspaceDb, seed.workspace],
          ['vscode-web-state-db-global', seed.profile],
        ]) {
          if (!values) continue;
          await new Promise((res, rej) => {
            const r = indexedDB.open(dbName);
            r.onupgradeneeded = () => r.result.createObjectStore('ItemTable');
            r.onsuccess = () => {
              const db = r.result;
              const tx = db.transaction('ItemTable', 'readwrite');
              for (const [k, v] of Object.entries(values)) tx.objectStore('ItemTable').put(v, k);
              tx.oncomplete = () => {
                db.close();
                res();
              };
              tx.onerror = rej;
            };
            r.onerror = rej;
          });
        }
      },
      { target, seed },
    );
  }
  const layout = layouts.forWorkbench(
    {
      loadURL: (u) => page.goto(u),
      executeJavaScript: (s) => page.evaluate(s),
      getURL: () => page.url(),
      isDestroyed: () => page.isClosed(),
    },
    { profile: 'folder', workspace: id },
  );
  await layout.load(url, async (u) => {
    await page.goto(u);
  });
  await page.waitForSelector('.monaco-workbench');
  await page.waitForTimeout(3000);
  const x = {
    page,
    layout,
    url,
    ins,
    async close() {
      await layout.prepareClose();
      layout.dispose();
      await page.close();
    },
  };
  opened.push(x);
  return x;
}
async function command(p, label) {
  await p.keyboard.press('Control+Shift+p');
  await p.keyboard.type(label);
  await p.waitForTimeout(350);
  await p.keyboard.press('Enter');
  await p.waitForTimeout(600);
}
async function tabs(p) {
  return p.locator('.part.panel .composite-bar .action-item .action-label').allTextContents();
}
async function sidebar(p) {
  return p.locator('.part.sidebar').evaluate((e) => e.getBoundingClientRect().width);
}
try {
  const a = await open('fresh');
  assert.equal(await sidebar(a.page), 0);
  await command(a.page, 'View: Toggle Panel');
  const freshTabs = await tabs(a.page);
  console.log('fresh', freshTabs);
  assert.deepEqual(freshTabs, ['Terminal', 'Problems', 'Agent Hub CI']);
  await a.page.screenshot({ path: root + '/fresh.png' });
  // The Files rail uses these editor commands; shortcuts must still reveal it.
  for (const key of ['Control+Shift+f', 'Control+Shift+g', 'Control+Shift+x']) {
    await a.page.keyboard.press(key);
    await a.page.waitForTimeout(1000);
    assert.ok((await sidebar(a.page)) > 0, key);
  }
  await a.page.keyboard.press('Control+b');
  await a.page.waitForTimeout(500);
  assert.equal(await sidebar(a.page), 0);
  await a.page.keyboard.press('Control+Shift+f');
  await a.page.waitForTimeout(500);
  assert.ok((await sidebar(a.page)) > 0);
  for (const label of ['Output', 'Debug Console', 'Ports']) {
    await a.page.locator('.part.panel .composite-bar').click({ button: 'right' });
    await a.page.getByRole('menuitemcheckbox', { name: label, exact: true }).click();
    await a.page.keyboard.press('Enter');
    await a.page.waitForTimeout(400);
    await a.page.keyboard.press('Escape');
    await a.page.waitForTimeout(400);
    assert.ok((await tabs(a.page)).includes(label), label);
  }
  await a.page.screenshot({ path: root + '/restored.png' });
  // A second hosted workspace shares profile pins and has its own hidden sidebar.
  const b = await open('second');
  assert.equal(await sidebar(b.page), 0);
  await command(b.page, 'View: Toggle Panel');
  assert.ok((await tabs(b.page)).includes('Output'));
  await b.close();
  await a.close();
  await runtime.stopAll();
  runtime = newRuntime();
  layouts = createEditorLayouts(path.join(root, 'layout.json'), console.log);
  const restart = await open('fresh');
  assert.ok((await sidebar(restart.page)) > 0);
  await command(restart.page, 'View: Toggle Panel');
  console.log('restart', await tabs(restart.page));
  for (const label of ['Output', 'Debug Console', 'Ports'])
    assert.ok((await tabs(restart.page)).includes(label));
  await restart.page.screenshot({ path: root + '/restart.png' });
  await restart.close();
  report.push(
    'fresh defaults; Search/SCM/Extensions; sidebar shortcut; Output/Debug Console/Ports restoration; concurrent workspaces; close/server/app restart',
  );
  // New profile bucket/origin: existing uncustomized records lacking layout keys migrate.
  await runtime.stopAll();
  runtime = newRuntime();
  layouts = createEditorLayouts(path.join(root, 'existing-layout.json'), console.log);
  const existing = await open('existing', {
    profile: { unrelated: 'keep' },
    workspace: { unrelated: 'keep' },
  });
  assert.equal(await sidebar(existing.page), 0);
  await command(existing.page, 'View: Toggle Panel');
  assert.deepEqual(await tabs(existing.page), ['Terminal', 'Problems', 'Agent Hub CI']);
  await existing.close();
  report.push('existing absent-state migration');
  await runtime.stopAll();
  runtime = newRuntime();
  layouts = createEditorLayouts(path.join(root, 'custom-layout.json'), console.log);
  const customPins = JSON.stringify([
    { id: 'workbench.panel.output', pinned: true, visible: true, order: 0 },
    { id: 'terminal', pinned: true, visible: true, order: 1 },
    { id: 'workbench.panel.markers', pinned: false, visible: true, order: 2 },
    { id: 'workbench.view.extension.agentHubCI', pinned: false, visible: true, order: 3 },
    { id: 'workbench.panel.repl', pinned: false, visible: true, order: 4 },
    { id: '~remote.forwardedPortsContainer', pinned: false, visible: true, order: 5 },
  ]);
  const custom = await open('custom', {
    profile: { 'workbench.panel.pinnedPanels': customPins },
    workspace: { 'workbench.sideBar.hidden': 'false' },
  });
  assert.ok((await sidebar(custom.page)) > 0);
  await command(custom.page, 'View: Toggle Panel');
  assert.deepEqual(await tabs(custom.page), ['Output', 'Terminal']);
  await custom.close();
  report.push('explicit sidebar visibility and custom panel order/pins preserved');
  console.log('PASS', report);
  fs.writeFileSync(root + '/report.json', JSON.stringify(report, null, 2));
} finally {
  for (const x of opened) {
    x.layout.dispose();
    if (!x.page.isClosed()) await x.page.close();
  }
  await browser.close();
  await runtime.stopAll();
}

// Opt-in integration verification against the published ah3 archive. Starts
// code-server and Chromium only; never starts an agent CLI. Run from repo root
// after npm run build:vscode-extension. Keeps screenshots and reports in /tmp.
/* global indexedDB, getComputedStyle */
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
async function open(id, seed, folder = work, profile = 'folder') {
  const ins = await runtime.startCodeServer({ folder });
  await ctx.addCookies([{ ...ins.cookie, url: ins.origin }]);
  const ws = path.join(root, `w-${++counter}.code-workspace`);
  fs.writeFileSync(ws, codeModeWorkspaceContent(folder, {}));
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
    { profile, workspace: id },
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
// Palette that waits for the quick input: reliable while modal editors are open.
async function palette(p, label, pick) {
  await p.locator('.monaco-workbench').click({ position: { x: 700, y: 300 } });
  await p.keyboard.press('F1');
  await p.locator('.quick-input-widget input').waitFor();
  await p.keyboard.type(label);
  await p.waitForTimeout(1200);
  await p.keyboard.press('Enter');
  await p.waitForTimeout(1000);
  if (pick) {
    // The follow-up picker can open late; typing earlier lands in the terminal.
    await p.locator('.quick-input-widget input').waitFor();
    await p.keyboard.type(pick);
    await p.waitForTimeout(800);
    await p.keyboard.press('Enter');
    await p.waitForTimeout(4000);
  }
}
// ah3 switches in place, then asks to reload ("The current workspace has been
// removed from the current profile"); the user's path is to accept the reload.
async function switchProfile(p, name) {
  await palette(p, 'Profiles: Switch Profile', name);
  const reload = p.getByRole('button', { name: 'Reload', exact: true });
  await reload.waitFor({ timeout: 8000 }).catch(() => {});
  if (await reload.isVisible()) {
    await reload.click();
    await p.waitForTimeout(1000);
    await p.waitForSelector('.monaco-workbench');
    await p.waitForTimeout(3000);
  }
  const { profiles, associations } = await storageOf(p);
  const id = profiles.find((d) => d.name === name)?.id;
  const u = new URL(p.url());
  const uri = `vscode-remote://${u.host}${u.searchParams.get('workspace')}`;
  if (!(id && associations[uri] === id)) {
    await p.screenshot({ path: `${root}/switch-${name}-failed.png` });
    assert.fail(`switched to ${name}: ${JSON.stringify({ uri, profiles, associations })}`);
  }
}
async function createProfile(p, name) {
  await palette(p, 'Profiles: New Profile');
  await p.locator('.profiles-editor input.input').first().fill(name);
  await p.getByText('Create', { exact: true }).last().click();
  await p.waitForTimeout(2500);
  // Close the modal Profiles editor.
  await p.mouse.click(1240, 107);
  await p.waitForTimeout(800);
}
const storageOf = (p) =>
  p.evaluate(() => ({
    profiles: JSON.parse(localStorage.getItem('userDataProfiles') ?? '[]').map((d) => ({
      name: d.name,
      id: d.location.path.split('/').pop(),
    })),
    associations: JSON.parse(localStorage.getItem('profileAssociations') ?? '{}').workspaces ?? {},
  }));
async function showPanel(p) {
  if (!(await p.locator('.part.panel .composite-bar').isVisible()))
    await palette(p, 'View: Toggle Panel');
  await p.locator('.part.panel .composite-bar').waitFor();
}
async function setPinned(p, label, pinned) {
  await showPanel(p);
  // Match items by text: their computed accessible names are not reliable here.
  const item = p.locator('[role=menuitemcheckbox]').filter({ hasText: new RegExp(`^${label}$`) });
  for (let attempt = 0; attempt < 3; attempt++) {
    if ((await tabs(p)).includes(label) === pinned) return;
    await p.locator('.part.panel .composite-bar').click({ button: 'right' });
    // The menu fades in; a click during the animation can miss.
    await p.waitForTimeout(500);
    await item.click();
    await p.waitForTimeout(600);
    if (await item.isVisible()) await p.keyboard.press('Escape');
  }
  assert.equal((await tabs(p)).includes(label), pinned, label);
}
const editorBackground = (p) =>
  p
    .locator('.monaco-workbench')
    .evaluate((e) => getComputedStyle(e).getPropertyValue('--vscode-editor-background').trim());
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
  for (const label of ['Output', 'Debug Console', 'Ports']) await setPinned(a.page, label, true);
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

  // Named profiles: two profiles with distinct settings and pins, two workspaces
  // (sessions) on one folder selecting different profiles, switching, reload,
  // code-server restart (new origins) and app restart (new coordinator).
  await runtime.stopAll();
  runtime = newRuntime();
  const profilesFile = path.join(root, 'profiles-layout.json');
  layouts = createEditorLayouts(profilesFile, console.log);
  const named = path.join(root, 'named');
  fs.mkdirSync(named);
  const P = 'named-folder';
  const one = await open('ws-one', undefined, named, P);
  await createProfile(one.page, 'Alpha');
  await createProfile(one.page, 'Beta');
  const ids = Object.fromEntries((await storageOf(one.page)).profiles.map((d) => [d.name, d.id]));
  assert.ok(ids.Alpha && ids.Beta && ids.Alpha !== ids.Beta);
  const profileDir = (name) => path.join(root, 'user-data', 'User', 'profiles', ids[name]);
  await switchProfile(one.page, 'Alpha');
  fs.writeFileSync(
    path.join(profileDir('Alpha'), 'settings.json'),
    JSON.stringify({ 'workbench.colorCustomizations': { 'editor.background': '#123456' } }),
  );
  // ah3 reads a profile's settings file through the remote file system on load.
  await one.page.reload();
  await one.page.waitForSelector('.monaco-workbench');
  await one.page.waitForTimeout(3000);
  const lightBg = await editorBackground(one.page);
  assert.equal(lightBg.toLowerCase(), '#123456', 'Alpha settings apply');
  await setPinned(one.page, 'Output', true);
  await setPinned(one.page, 'Ports', false);
  const alphaTabs = await tabs(one.page);
  await switchProfile(one.page, 'Beta');
  const darkBg = await editorBackground(one.page);
  assert.notEqual(lightBg, darkBg, 'profile settings apply per profile');
  await setPinned(one.page, 'Ports', true);
  await setPinned(one.page, 'Output', false);
  const betaTabs = await tabs(one.page);
  assert.notDeepEqual(alphaTabs, betaTabs);
  const two = await open('ws-two', undefined, named, P);
  await switchProfile(two.page, 'Alpha');
  await showPanel(two.page);
  assert.deepEqual(await tabs(two.page), alphaTabs, 'second workspace uses Alpha pins');
  assert.equal(await editorBackground(two.page), lightBg);
  await one.page.reload();
  await one.page.waitForSelector('.monaco-workbench');
  await one.page.waitForTimeout(3000);
  await showPanel(one.page);
  assert.deepEqual(await tabs(one.page), betaTabs, 'reload keeps Beta');
  const extensionsBefore = Object.fromEntries(
    ['Alpha', 'Beta'].map((n) => {
      const f = path.join(profileDir(n), 'extensions.json');
      return [n, fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null];
    }),
  );
  await two.close();
  await one.close();
  const expectProfile = async (x, name) => {
    const { profiles, associations } = await storageOf(x.page);
    assert.deepEqual(
      profiles.map((d) => d.name),
      ['Alpha', 'Beta'],
    );
    const u = new URL(x.page.url());
    const uri = `vscode-remote://${u.host}${u.searchParams.get('workspace')}`;
    assert.equal(associations[uri], ids[name], `${name} selected`);
    await showPanel(x.page);
    assert.deepEqual(await tabs(x.page), name === 'Alpha' ? alphaTabs : betaTabs, name);
    assert.equal(await editorBackground(x.page), name === 'Alpha' ? lightBg : darkBg);
  };
  for (const restart of ['code-server', 'app']) {
    await runtime.stopAll();
    runtime = newRuntime();
    if (restart === 'app') layouts = createEditorLayouts(profilesFile, console.log);
    const first = await open('ws-one', undefined, named, P);
    await expectProfile(first, 'Beta');
    await first.page.screenshot({ path: `${root}/${restart}-restart-beta.png` });
    await first.close();
    const second = await open('ws-two', undefined, named, P);
    await expectProfile(second, 'Alpha');
    await second.page.screenshot({ path: `${root}/${restart}-restart-alpha.png` });
    await second.close();
  }
  for (const n of ['Alpha', 'Beta']) {
    const f = path.join(profileDir(n), 'extensions.json');
    assert.equal(fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null, extensionsBefore[n]);
  }
  // Concurrent sessions reopening together on one fresh origin (and after an
  // app restart): both restore their own profile. The sibling's entry is added
  // under a live editor, which is told to re-read; its later profile switch
  // must not write back a stale copy that drops the sibling.
  let liveProfile = 'Beta';
  for (const restart of ['code-server', 'app']) {
    await runtime.stopAll();
    runtime = newRuntime();
    if (restart === 'app') layouts = createEditorLayouts(profilesFile, console.log);
    const live = await open('ws-one', undefined, named, P);
    const sibling = await open('ws-two', undefined, named, P);
    await expectProfile(live, liveProfile);
    await expectProfile(sibling, 'Alpha');
    await sibling.page.screenshot({ path: `${root}/${restart}-concurrent-alpha.png` });
    liveProfile = liveProfile === 'Beta' ? 'Alpha' : 'Beta';
    await switchProfile(live.page, liveProfile);
    await expectProfile(sibling, 'Alpha');
    await sibling.close();
    await live.close();
  }
  await runtime.stopAll();
  runtime = newRuntime();
  const alone = await open('ws-two', undefined, named, P);
  await expectProfile(alone, 'Alpha');
  await alone.close();
  const saved = JSON.parse(fs.readFileSync(profilesFile, 'utf8'));
  assert.equal(saved.version, 2);
  report.push(
    'named profiles: two profiles with distinct settings/pins, switching, two workspaces, reload, code-server and app restart, both sessions reopening together on their own profiles',
  );
  console.log('PASS', report);
  fs.writeFileSync(root + '/report.json', JSON.stringify(report, null, 2));
} catch (err) {
  for (const [i, x] of opened.entries())
    if (!x.page.isClosed()) await x.page.screenshot({ path: `${root}/failure-${i}.png` });
  throw err;
} finally {
  for (const x of opened) {
    x.layout.dispose();
    if (!x.page.isClosed()) await x.page.close();
  }
  await browser.close();
  await runtime.stopAll();
}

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
const {
  createCodeServerRuntime,
  readBundledExtension,
  codeServerInstallExtensionArgv,
  installedExtensionFolder,
} = await import(`${repo}/electron/code-server-runtime.ts`);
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
const bundled = readBundledExtension(path.join(repo, 'electron/vscode-extension/dist'));
assert.ok(bundled, 'run npm run build:vscode-extension first');
// What earlier app versions did: install the extension into the Default profile only.
fs.writeFileSync(path.join(root, 'config.yaml'), 'auth: password\n');
const legacyVsix = path.join(root, 'legacy.vsix');
fs.copyFileSync(bundled.vsixPath, legacyVsix);
execFileSync(
  path.join(install, 'lib', 'node'),
  codeServerInstallExtensionArgv({
    installDir: install,
    extension: legacyVsix,
    extensionsDir: path.join(root, 'extensions'),
    userDataDir: path.join(root, 'user-data'),
    configPath: path.join(root, 'config.yaml'),
  }),
  { env: { ...process.env, XDG_DATA_HOME: path.join(root, 'data') }, stdio: 'ignore' },
);
assert.ok(await installedExtensionFolder(path.join(root, 'extensions'), bundled.id));
let runtime;
function newRuntime() {
  return createCodeServerRuntime({
    rootDir: root,
    extension: bundled,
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
  // ah3 records a switch to Default explicitly under this id.
  const id =
    name === 'Default' ? '__default__profile__' : profiles.find((d) => d.name === name)?.id;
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
const defaultTabs = ['Terminal', 'Problems', 'Agent Hub CI'];
/** The layout records of a profile's own pin database, or null when it does not exist. */
const profileDb = (p, id) => databaseRecords(p, `vscode-web-state-db-global-${id}`);
const defaultProfileDb = (p) => databaseRecords(p, 'vscode-web-state-db-global');
const databaseRecords = (p, database) =>
  p.evaluate(async (name) => {
    if (!(await indexedDB.databases()).some((d) => d.name === name)) return null;
    const db = await new Promise((res, rej) => {
      const r = indexedDB.open(name);
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    try {
      const store = db.transaction('ItemTable').objectStore('ItemTable');
      const get = (k) =>
        new Promise((res) => {
          const r = store.get(k);
          r.onsuccess = () => res(r.result ?? null);
        });
      return {
        pins: await get('workbench.panel.pinnedPanels'),
        marker: await get('agentHub.layout.v1'),
      };
    } finally {
      db.close();
    }
  }, database);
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
const themeBackground = JSON.parse(
  fs.readFileSync(
    path.join(repo, 'electron/vscode-extension/themes/agent-hub-dark-color-theme.json'),
    'utf8',
  ),
).colors['editor.background'].toLowerCase();
// Opens the Extensions view on the bundled extension and returns its enabled context menu labels.
async function agentHubExtensionMenu(p) {
  await palette(p, 'Extensions: Show Built-in Extensions');
  await p.locator('.extensions-viewlet .suggest-input-container').first().click();
  await p.keyboard.press('Control+a');
  await p.keyboard.type('@builtin Agent Hub');
  await p.waitForTimeout(2500);
  const item = p
    .locator('.extensions-viewlet .extension-list-item')
    .filter({ hasText: 'Agent Hub' });
  await item.first().click({ button: 'right' });
  await p.waitForTimeout(800);
  // Disabled entries stay listed; only enabled ones are offered.
  return p.locator('.context-view .action-item:not(.disabled) .action-label').allTextContents();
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
  assert.equal((await editorBackground(restart.page)).toLowerCase(), themeBackground);
  await restart.close();
  assert.equal(
    await installedExtensionFolder(path.join(root, 'extensions'), bundled.id),
    null,
    'the Default-profile copy from earlier versions is removed',
  );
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

  // Panel defaults in a profile created empty while the editor runs: seeded
  // before its first use, a restored tab survives switching away and back,
  // and an app restart keeps that choice instead of resetting the layout.
  await runtime.stopAll();
  runtime = newRuntime();
  const freshFile = path.join(root, 'fresh-profile-layout.json');
  layouts = createEditorLayouts(freshFile, console.log);
  const freshFolder = path.join(root, 'fresh-profile');
  fs.mkdirSync(freshFolder);
  const F = 'fresh-profile-folder';
  const fp = await open('fp-ws', undefined, freshFolder, F);
  await showPanel(fp.page);
  assert.deepEqual(await tabs(fp.page), defaultTabs, 'Default profile defaults');
  await createProfile(fp.page, 'Delta');
  const deltaId = (await storageOf(fp.page)).profiles.find((d) => d.name === 'Delta').id;
  const seeded = await profileDb(fp.page, deltaId);
  console.log('Delta database right after creation', seeded);
  assert.equal(seeded?.marker, '1', 'seeded before first use');
  await switchProfile(fp.page, 'Delta');
  await showPanel(fp.page);
  assert.deepEqual(await tabs(fp.page), defaultTabs, 'panel defaults in Delta on first use');
  await fp.page.screenshot({ path: `${root}/fresh-profile-defaults.png` });
  await setPinned(fp.page, 'Output', true);
  const deltaTabs = [...defaultTabs, 'Output'].sort();
  assert.deepEqual((await tabs(fp.page)).sort(), deltaTabs);
  await switchProfile(fp.page, 'Default');
  await showPanel(fp.page);
  // Restoring a tab opens it, and the workbench always shows the active panel's
  // tab, pinned or not (the active panel is workspace state, not profile).
  // Default's own pins are unchanged; with Problems active (not the terminal, which would take keyboard focus) its strip is
  // exactly the defaults.
  const outputPin = (text) =>
    JSON.parse(text).find((x) => x.id === 'workbench.panel.output')?.pinned;
  assert.equal(outputPin((await defaultProfileDb(fp.page)).pins), false, 'Default pins kept');
  assert.equal(outputPin((await profileDb(fp.page, deltaId)).pins), true, 'Delta pins kept');
  await fp.page
    .locator('.part.panel .composite-bar .action-item .action-label')
    .filter({ hasText: /^Problems$/ })
    .click();
  await fp.page.waitForTimeout(800);
  assert.deepEqual(await tabs(fp.page), defaultTabs, 'Default unaffected by Delta');
  await switchProfile(fp.page, 'Delta');
  await showPanel(fp.page);
  assert.deepEqual(
    (await tabs(fp.page)).sort(),
    deltaTabs,
    'Delta keeps restored Output after a switch',
  );
  await fp.close();
  await runtime.stopAll();
  runtime = newRuntime();
  layouts = createEditorLayouts(freshFile, console.log);
  const fp2 = await open('fp-ws', undefined, freshFolder, F);
  assert.ok(
    Object.values((await storageOf(fp2.page)).associations).includes(deltaId),
    'Delta restored after app restart',
  );
  await showPanel(fp2.page);
  assert.deepEqual(
    (await tabs(fp2.page)).sort(),
    deltaTabs,
    'restored Output survives app restart',
  );
  await fp2.page.screenshot({ path: `${root}/fresh-profile-restart.png` });
  await fp2.close();
  report.push(
    'new empty profile: panel defaults seeded right after creation, restored Output kept across a profile switch and an app restart, Default unaffected',
  );

  // The bundled extension in named profiles: a profile created with empty
  // contents has it (CI tab, Agent Hub theme), it cannot be uninstalled, and
  // disabling it in that profile survives an app restart while Default keeps it.
  await runtime.stopAll();
  runtime = newRuntime();
  const extFile = path.join(root, 'ext-layout.json');
  layouts = createEditorLayouts(extFile, console.log);
  const extFolder = path.join(root, 'ext');
  fs.mkdirSync(extFolder);
  const E = 'ext-folder';
  const g = await open('ext-ws', undefined, extFolder, E);
  await createProfile(g.page, 'Gamma');
  await switchProfile(g.page, 'Gamma');
  const gammaId = (await storageOf(g.page)).profiles.find((d) => d.name === 'Gamma').id;
  const gammaDir = path.join(root, 'user-data', 'User', 'profiles', gammaId);
  const gammaExtensions = path.join(gammaDir, 'extensions.json');
  assert.ok(
    !fs.existsSync(gammaExtensions) ||
      !fs.readFileSync(gammaExtensions, 'utf8').includes(bundled.id),
    'Gamma was created empty',
  );
  await showPanel(g.page);
  console.log('new empty profile', await tabs(g.page));
  assert.deepEqual(await tabs(g.page), defaultTabs, 'panel defaults in a new empty profile');
  assert.equal((await editorBackground(g.page)).toLowerCase(), themeBackground, 'Agent Hub theme');
  await g.page.screenshot({ path: `${root}/new-profile-extension.png` });
  const menu = await agentHubExtensionMenu(g.page);
  console.log('extension menu', menu);
  assert.ok(!menu.some((l) => /^Uninstall/.test(l)), 'built in: Uninstall not offered');
  assert.ok(menu.includes('Disable'), 'Disable offered');
  await g.page
    .locator('.context-view .action-label')
    .filter({ hasText: /^Disable$/ })
    .click();
  await g.page.waitForTimeout(3000);
  const restartExtensions = g.page.getByRole('button', { name: /Restart Extensions|Reload/ });
  if (
    await restartExtensions
      .first()
      .isVisible()
      .catch(() => false)
  ) {
    await restartExtensions.first().click();
    await g.page.waitForTimeout(1000);
    await g.page.waitForSelector('.monaco-workbench');
    await g.page.waitForTimeout(4000);
  }
  await showPanel(g.page);
  assert.ok(!(await tabs(g.page)).includes('Agent Hub CI'), 'disabled in Gamma');
  await g.page.screenshot({ path: `${root}/disabled-in-profile.png` });
  await g.close();
  await runtime.stopAll();
  runtime = newRuntime();
  layouts = createEditorLayouts(extFile, console.log);
  const g2 = await open('ext-ws', undefined, extFolder, E);
  const { associations } = await storageOf(g2.page);
  assert.ok(Object.values(associations).includes(gammaId), 'Gamma restored');
  await showPanel(g2.page);
  assert.ok(!(await tabs(g2.page)).includes('Agent Hub CI'), 'disable survives restart');
  await g2.page.screenshot({ path: `${root}/disabled-after-restart.png` });
  await g2.close();
  const d = await open('ext-default', undefined, extFolder, E);
  await showPanel(d.page);
  assert.ok((await tabs(d.page)).includes('Agent Hub CI'), 'Default keeps the extension');
  assert.equal((await editorBackground(d.page)).toLowerCase(), themeBackground);
  await d.close();
  report.push(
    'bundled extension: Default-profile copy removed, new empty named profile has the CI tab and Agent Hub theme, no Uninstall, per-profile disable survives app restart, Default unaffected',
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

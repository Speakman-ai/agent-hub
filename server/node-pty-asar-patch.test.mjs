import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import vm from 'vm';
import { createRequire } from 'module';
import {
  nodePtyAsarPatchOk,
  patchNodePtyAsarPaths,
  patchNodePtyAsarSource,
} from '../scripts/lib/node-pty-asar-patch.mjs';
import { patchNodePtyInstalls } from '../scripts/ensure-native-modules.mjs';

const require = createRequire(import.meta.url);

/** node-pty 1.1.0 lib/unixTerminal.js, lines 28-32. */
const NODE_PTY_1_1_0 = [
  "var helperPath = native.dir + '/spawn-helper';",
  'helperPath = path.resolve(__dirname, helperPath);',
  "helperPath = helperPath.replace('app.asar', 'app.asar.unpacked');",
  "helperPath = helperPath.replace('node_modules.asar', 'node_modules.asar.unpacked');",
].join('\n');

const PACKAGED_LIB =
  '/Applications/Agent Hub.app/Contents/Resources/app.asar.unpacked/server/node_modules/node-pty/lib';
const EXPECTED_HELPER =
  '/Applications/Agent Hub.app/Contents/Resources/app.asar.unpacked/server/node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper';

/** Run node-pty's own helper-path statements the way the packaged server loads them. */
function helperPathFrom(source, dirname = PACKAGED_LIB) {
  const lines = source.split('\n').filter((l) => /^\s*(var )?helperPath\s*=/.test(l));
  const ctx = { path, __dirname: dirname, native: { dir: '../prebuilds/darwin-arm64' } };
  vm.runInNewContext(`${lines.join('\n')}\nresult = helperPath;`, ctx);
  return ctx.result;
}

function installedUnixTerminal() {
  try {
    return path.join(
      path.dirname(require.resolve('node-pty/package.json')),
      'lib',
      'unixTerminal.js',
    );
  } catch {
    return null;
  }
}

describe('node-pty asar path patch', () => {
  it('reproduces the doubled unpacked path in unpatched node-pty', () => {
    expect(helperPathFrom(NODE_PTY_1_1_0)).toContain('app.asar.unpacked.unpacked');
  });

  it('keeps an already unpacked path and still unpacks an asar path', () => {
    const { source, status } = patchNodePtyAsarSource(NODE_PTY_1_1_0);
    expect(status).toBe('patched');
    expect(helperPathFrom(source)).toBe(EXPECTED_HELPER);
    expect(helperPathFrom(source, PACKAGED_LIB.replace('app.asar.unpacked', 'app.asar'))).toBe(
      EXPECTED_HELPER,
    );
    expect(patchNodePtyAsarSource(source)).toEqual({ source, status: 'already-patched' });
  });

  it('reports source without the asar rewrite as unrecognized', () => {
    expect(patchNodePtyAsarSource('var x = 1;').status).toBe('unrecognized');
  });

  const installed = installedUnixTerminal();
  it.skipIf(!installed)('installed node-pty resolves the packaged helper path once', () => {
    expect(helperPathFrom(fs.readFileSync(installed, 'utf8'))).toBe(EXPECTED_HELPER);
  });
});

describe('patchNodePtyInstalls', () => {
  let root;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'npty-patch-'));
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function makeModule(name, unix) {
    const dir = path.join(root, name);
    fs.mkdirSync(path.join(dir, 'lib'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"node-pty"}');
    if (unix != null) fs.writeFileSync(path.join(dir, 'lib', 'unixTerminal.js'), unix);
    return dir;
  }

  it('patches installed copies, including a donor copied in by the heal', () => {
    const dir = makeModule('server-pty', NODE_PTY_1_1_0);
    const logs = [];
    const [entry] = patchNodePtyInstalls({
      dirs: [dir, path.join(root, 'absent')],
      log: (m) => logs.push(m),
    });
    expect(nodePtyAsarPatchOk(entry.results)).toBe(true);
    expect(helperPathFrom(fs.readFileSync(path.join(dir, 'lib/unixTerminal.js'), 'utf8'))).toBe(
      EXPECTED_HELPER,
    );
    expect(logs.join('\n')).toMatch(/Patched node-pty/);
  });

  it('warns without failing the install when node-pty changed shape', () => {
    const dir = makeModule('odd-pty', 'var helperPath = elsewhere();');
    const logs = [];
    patchNodePtyInstalls({ dirs: [dir], log: (m) => logs.push(m) });
    expect(logs.join('\n')).toMatch(/Could not apply the node-pty asar path fix/);
    expect(nodePtyAsarPatchOk(patchNodePtyAsarPaths(makeModule('no-lib')))).toBe(false);
  });
});

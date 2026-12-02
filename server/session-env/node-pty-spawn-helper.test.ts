import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import {
  nodePtySpawnHelperPath,
  prepareNodePtySpawnHelper,
  spawnHelperProblem,
} from './node-pty-spawn-helper.js';

const STOCK = "helperPath = helperPath.replace('app.asar', 'app.asar.unpacked');";
const PATCHED =
  "helperPath = helperPath.replace(/app\\.asar(?!\\.unpacked)/, 'app.asar.unpacked');";

let root: string;
beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'pty-helper-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function fixture(dir: string) {
  const native = path.join(root, dir, 'pty.node');
  const helper = path.join(root, dir, 'spawn-helper');
  mkdirSync(path.dirname(native), { recursive: true });
  writeFileSync(native, 'fixture');
  writeFileSync(helper, 'fixture');
  chmodSync(helper, 0o644);
  return { native, helper };
}

describe('prepareNodePtySpawnHelper', () => {
  it('repairs the non-executable macOS helper beside the loaded native binding', () => {
    const unused = fixture('build/Release');
    const selected = fixture('prebuilds/darwin-arm64');
    prepareNodePtySpawnHelper(path.join(root, 'lib/index.js'), [selected.native], 'darwin');
    expect(statSync(selected.helper).mode & 0o777).toBe(0o744);
    expect(statSync(unused.helper).mode & 0o777).toBe(0o644);
  });

  it('leaves executable helpers unchanged', () => {
    const selected = fixture('build/Release');
    chmodSync(selected.helper, 0o755);
    prepareNodePtySpawnHelper(path.join(root, 'lib/index.js'), [selected.native], 'darwin');
    expect(statSync(selected.helper).mode & 0o777).toBe(0o755);
  });

  it('does not touch other native packages or non-macOS installs', () => {
    const selected = fixture('prebuilds/darwin-arm64');
    prepareNodePtySpawnHelper(path.join(root, 'lib/index.js'), [selected.native], 'linux');
    expect(statSync(selected.helper).mode & 0o777).toBe(0o644);
    prepareNodePtySpawnHelper(path.join(root, 'other/lib/index.js'), [selected.native], 'darwin');
    expect(statSync(selected.helper).mode & 0o777).toBe(0o644);
  });

  it('explains a missing launcher instead of reporting an opaque spawn failure', () => {
    const selected = fixture('build/Release');
    rmSync(selected.helper);
    expect(() =>
      prepareNodePtySpawnHelper(path.join(root, 'lib/index.js'), [selected.native], 'darwin'),
    ).toThrow(/terminal launcher.*Reinstall/s);
  });

  it('checks the doubled path unpatched node-pty would spawn, and names it with the errno', () => {
    const base = path.join(root, 'Resources/app.asar.unpacked/server/node_modules/node-pty');
    const native = path.join(base, 'prebuilds/darwin-arm64/pty.node');
    mkdirSync(path.dirname(native), { recursive: true });
    mkdirSync(path.join(base, 'lib'), { recursive: true });
    writeFileSync(native, 'fixture');
    writeFileSync(path.join(path.dirname(native), 'spawn-helper'), 'fixture');
    chmodSync(path.join(path.dirname(native), 'spawn-helper'), 0o755);
    writeFileSync(path.join(base, 'lib/unixTerminal.js'), STOCK);
    const entry = path.join(base, 'lib/index.js');
    expect(() => prepareNodePtySpawnHelper(entry, [native], 'darwin')).toThrow(
      /app\.asar\.unpacked\.unpacked\/.*spawn-helper \(ENOENT\).*asar patch/s,
    );
    writeFileSync(path.join(base, 'lib/unixTerminal.js'), PATCHED);
    expect(() => prepareNodePtySpawnHelper(entry, [native], 'darwin')).not.toThrow();
  });

  it('does not change modes inside a signed app bundle', () => {
    const selected = fixture('Agent Hub.app/Contents/Resources/node-pty/build/Release');
    const entry = path.join(root, 'Agent Hub.app/Contents/Resources/node-pty/lib/index.js');
    expect(() => prepareNodePtySpawnHelper(entry, [selected.native], 'darwin')).toThrow(
      /\(EACCES\)/,
    );
    expect(statSync(selected.helper).mode & 0o777).toBe(0o644);
  });
});

describe('nodePtySpawnHelperPath', () => {
  const unpacked =
    '/A.app/Contents/Resources/app.asar.unpacked/server/node_modules/node-pty/build/Release';
  it('mirrors stock and patched node-pty rewrites', () => {
    expect(nodePtySpawnHelperPath(unpacked, STOCK)).toContain('app.asar.unpacked.unpacked/');
    expect(nodePtySpawnHelperPath(unpacked, PATCHED)).toBe(`${unpacked}/spawn-helper`);
    expect(nodePtySpawnHelperPath(unpacked.replace('.unpacked', ''), PATCHED)).toBe(
      `${unpacked}/spawn-helper`,
    );
  });

  it('reports an executable helper as fine', () => {
    const { helper } = fixture('x');
    chmodSync(helper, 0o755);
    expect(spawnHelperProblem(helper)).toBeNull();
    expect(spawnHelperProblem(path.join(root, 'missing'))).toBe('ENOENT');
  });
});

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { afterPack, prepareNodePtyForPackaging } from './after-pack.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const UNPATCHED_UNIX = [
  "var helperPath = native.dir + '/spawn-helper';",
  'helperPath = path.resolve(__dirname, helperPath);',
  "helperPath = helperPath.replace('app.asar', 'app.asar.unpacked');",
  "helperPath = helperPath.replace('node_modules.asar', 'node_modules.asar.unpacked');",
].join('\n');

let root: string;
beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'after-pack-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function fakeNodePty(unixSource = UNPATCHED_UNIX) {
  const dir = path.join(
    root,
    'Agent Hub.app/Contents/Resources/app.asar.unpacked/server/node_modules/node-pty',
  );
  const helpers = ['prebuilds/darwin-arm64', 'prebuilds/darwin-x64', 'build/Release'].map((d) => {
    mkdirSync(path.join(dir, d), { recursive: true });
    const helper = path.join(dir, d, 'spawn-helper');
    writeFileSync(helper, 'bin');
    chmodSync(helper, 0o644);
    return helper;
  });
  mkdirSync(path.join(dir, 'lib'), { recursive: true });
  writeFileSync(path.join(dir, 'package.json'), '{"name":"node-pty"}');
  writeFileSync(path.join(dir, 'lib/unixTerminal.js'), unixSource);
  return { dir, helpers };
}

describe('electron-builder afterPack', () => {
  it('is wired into the build config', () => {
    const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as {
      build: { afterPack?: string };
    };
    expect(pkg.build.afterPack).toBe('./electron/after-pack.mjs');
  });

  it('sets every node-pty spawn-helper to 0755 for both mac architectures', async () => {
    const { helpers } = fakeNodePty();
    await afterPack({ appOutDir: root });
    for (const helper of helpers) expect(statSync(helper).mode & 0o777).toBe(0o755);
  });

  it('patches the asar rewrite in the packaged node-pty', async () => {
    const { dir } = fakeNodePty();
    await prepareNodePtyForPackaging(root, () => {});
    const source = readFileSync(path.join(dir, 'lib/unixTerminal.js'), 'utf8');
    expect(source).toContain(".replace(/app\\.asar(?!\\.unpacked)/, 'app.asar.unpacked')");
    expect(source).not.toContain(".replace('app.asar',");
  });

  it('fails the build when node-pty no longer has a recognizable asar rewrite', async () => {
    fakeNodePty('var helperPath = resolveHelper();');
    await expect(prepareNodePtyForPackaging(root, () => {})).rejects.toThrow(
      /node-pty asar path fix/,
    );
  });

  it('does nothing for an app without node-pty', async () => {
    await expect(prepareNodePtyForPackaging(root, () => {})).resolves.toEqual({
      dirs: [],
      helpers: [],
      pruned: [],
    });
  });

  it('keeps only the target platform prebuilds of node-pty', async () => {
    const { dir } = fakeNodePty();
    for (const d of ['prebuilds/win32-x64', 'prebuilds/win32-arm64']) {
      mkdirSync(path.join(dir, d), { recursive: true });
      writeFileSync(path.join(dir, d, 'conpty.node'), 'bin');
    }
    await afterPack({ appOutDir: root, electronPlatformName: 'linux' });
    expect(readdirSync(path.join(dir, 'prebuilds'))).toEqual([]);
    // The Linux build's own binary lives in build/Release, which stays.
    expect(statSync(path.join(dir, 'build/Release/spawn-helper')).isFile()).toBe(true);
  });

  it('keeps the Windows prebuilds in a Windows package and drops the macOS ones', async () => {
    const { dir } = fakeNodePty();
    mkdirSync(path.join(dir, 'prebuilds/win32-x64'), { recursive: true });
    writeFileSync(path.join(dir, 'prebuilds/win32-x64/conpty.node'), 'bin');
    await afterPack({ appOutDir: root, electronPlatformName: 'win32' });
    expect(readdirSync(path.join(dir, 'prebuilds'))).toEqual(['win32-x64']);
  });

  it('keeps both macOS architectures in a macOS package', async () => {
    const { dir } = fakeNodePty();
    mkdirSync(path.join(dir, 'prebuilds/win32-x64'), { recursive: true });
    await afterPack({ appOutDir: root, electronPlatformName: 'darwin' });
    expect(readdirSync(path.join(dir, 'prebuilds')).sort()).toEqual(['darwin-arm64', 'darwin-x64']);
  });
});

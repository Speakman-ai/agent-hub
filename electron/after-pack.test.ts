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
import {
  afterPack,
  assertOnnxRuntimeForTarget,
  assertSharpForTarget,
  prepareNodePtyForPackaging,
  substituteOnnxRuntimeForTarget,
} from './after-pack.mjs';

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

describe('afterPack onnxruntime pruning', () => {
  function fakeOnnx() {
    const modules = path.join(root, 'resources/app.asar.unpacked/server/node_modules');
    const bin = path.join(modules, 'onnxruntime-node/bin/napi-v6');
    for (const d of ['darwin/arm64', 'linux/x64', 'linux/arm64', 'win32/x64', 'win32/arm64']) {
      mkdirSync(path.join(bin, d), { recursive: true });
      writeFileSync(path.join(bin, d, 'onnxruntime_binding.node'), 'bin');
      writeFileSync(path.join(bin, d, 'libonnxruntime.so.1'), 'lib');
    }
    mkdirSync(path.join(modules, 'onnxruntime-web/dist'), { recursive: true });
    return { modules, bin };
  }

  it('keeps only the target OS and CPU and drops onnxruntime-web', async () => {
    const { modules, bin } = fakeOnnx();
    await afterPack({ appOutDir: root, electronPlatformName: 'linux', arch: 3 });
    expect(readdirSync(bin)).toEqual(['linux']);
    expect(readdirSync(path.join(bin, 'linux'))).toEqual(['arm64']);
    expect(readdirSync(modules)).toEqual(['onnxruntime-node']);
  });

  it('keeps every CPU of the OS in a universal build', async () => {
    const { bin } = fakeOnnx();
    await afterPack({ appOutDir: root, electronPlatformName: 'win32', arch: 4 });
    expect(readdirSync(bin)).toEqual(['win32']);
    expect(readdirSync(path.join(bin, 'win32')).sort()).toEqual(['arm64', 'x64']);
  });
});

describe('afterPack sharp check', () => {
  function fakeSharp(cpus: string[]) {
    const modules = path.join(root, 'Contents/Resources/app.asar.unpacked/server/node_modules');
    mkdirSync(path.join(modules, 'sharp'), { recursive: true });
    for (const cpu of cpus) {
      const dir = path.join(modules, '@img', `sharp-darwin-${cpu}`);
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, 'package.json'), '{}');
    }
  }

  it('fails the build when the target CPU has no sharp binary', async () => {
    fakeSharp(['arm64']);
    await expect(
      afterPack({ appOutDir: root, electronPlatformName: 'darwin', arch: 1 }),
    ).rejects.toThrow(/no @img\/sharp-darwin-x64/);
  });

  it('passes when the target CPU has its sharp binary', async () => {
    fakeSharp(['arm64']);
    await afterPack({ appOutDir: root, electronPlatformName: 'darwin', arch: 3 });
    expect(assertSharpForTarget(root, 'darwin', 'arm64')).toHaveLength(1);
  });

  it('needs both CPUs in a universal build', () => {
    fakeSharp(['arm64']);
    expect(() => assertSharpForTarget(root, 'darwin', null)).toThrow(/sharp-darwin-x64/);
  });

  it('does nothing when sharp is not packaged', () => {
    expect(assertSharpForTarget(root, 'linux', 'x64')).toEqual([]);
  });
});

describe('afterPack onnxruntime target check', () => {
  const modulesDir = () =>
    path.join(root, 'app/Contents/Resources/app.asar.unpacked/server/node_modules');

  function packagedOnnx(entries: string[], version = '1.30.0') {
    const pkg = path.join(modulesDir(), 'onnxruntime-node');
    mkdirSync(pkg, { recursive: true });
    writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ version }));
    for (const d of entries) {
      const dir = path.join(pkg, 'bin/napi-v6', d);
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, 'onnxruntime_binding.node'), 'bin');
      writeFileSync(path.join(dir, 'libonnxruntime.1.dylib'), 'lib');
    }
    return pkg;
  }

  function stage(dir: string) {
    const pkg = path.join(dir, 'node_modules/onnxruntime-node');
    mkdirSync(path.join(pkg, 'bin/napi-v6/darwin/x64'), { recursive: true });
    writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ version: '1.22.0' }));
    writeFileSync(path.join(pkg, 'bin/napi-v6/darwin/x64/onnxruntime_binding.node'), 'bin');
    writeFileSync(path.join(pkg, 'bin/napi-v6/darwin/x64/libonnxruntime.1.22.0.dylib'), 'lib');
    mkdirSync(path.join(dir, 'node_modules/onnxruntime-common'), { recursive: true });
    writeFileSync(path.join(dir, 'node_modules/onnxruntime-common/package.json'), '{}');
  }

  it('fails when the target CPU has no onnxruntime binding', () => {
    packagedOnnx(['darwin/arm64']);
    expect(() => assertOnnxRuntimeForTarget(root, 'darwin', 'x64')).toThrow(
      /no darwin\/x64 onnxruntime binding/,
    );
    expect(assertOnnxRuntimeForTarget(root, 'darwin', 'arm64')).toHaveLength(1);
  });

  it('swaps in the staged macOS x64 runtime with its own onnxruntime-common', () => {
    const pkg = packagedOnnx(['darwin/arm64']);
    // Staged outside the packaged app, like release/.onnxruntime-darwin-x64.
    const staged = mkdtempSync(path.join(os.tmpdir(), 'ort-stage-'));
    try {
      stage(staged);
      expect(substituteOnnxRuntimeForTarget(root, 'darwin', 'x64', staged)).toEqual([pkg]);
      expect(JSON.parse(readFileSync(path.join(pkg, 'package.json'), 'utf8')).version).toBe(
        '1.22.0',
      );
      expect(
        statSync(path.join(pkg, 'node_modules/onnxruntime-common/package.json')).isFile(),
      ).toBe(true);
      expect(assertOnnxRuntimeForTarget(root, 'darwin', 'x64')).toHaveLength(1);
    } finally {
      rmSync(staged, { recursive: true, force: true });
    }
  });

  it('refuses to package macOS x64 without a staged runtime', () => {
    packagedOnnx(['darwin/arm64']);
    expect(() =>
      substituteOnnxRuntimeForTarget(root, 'darwin', 'x64', path.join(root, 'missing')),
    ).toThrow(/no staged onnxruntime-node@1.22.0/);
  });

  it('leaves other targets and packages that already have the binary alone', () => {
    packagedOnnx(['darwin/arm64', 'linux/x64']);
    expect(substituteOnnxRuntimeForTarget(root, 'darwin', 'arm64', path.join(root, 'x'))).toEqual(
      [],
    );
    expect(substituteOnnxRuntimeForTarget(root, 'linux', 'x64', path.join(root, 'x'))).toEqual([]);
  });
});

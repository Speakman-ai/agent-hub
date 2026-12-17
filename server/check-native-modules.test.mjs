import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  checkNativeModules,
  nativeModuleLoads,
  nodePtyRequirement,
  REQUIRED_NATIVE_MODULES,
} from '../scripts/check-native-modules.mjs';

const ok = () => '/srv/node_modules/x/index.js';
const missing = () => {
  const err = new Error("Cannot find module 'node-pty'");
  err.code = 'MODULE_NOT_FOUND';
  throw err;
};

function run(overrides = {}) {
  const lines = [];
  const code = checkNativeModules({
    resolve: ok,
    loads: () => true,
    env: { AGENT_HUB_REQUIRE_NODE_PTY: '1' },
    platform: 'linux',
    hasToolchain: () => true,
    log: (l) => lines.push(l),
    ...overrides,
  });
  return { code, out: lines.join('\n') };
}

describe('checkNativeModules', () => {
  it('lists node-pty as a native module the server needs', () => {
    expect(REQUIRED_NATIVE_MODULES.map((m) => m.name)).toContain('node-pty');
  });

  it('fails naming node-pty and the rebuild command when it does not resolve', () => {
    const { code, out } = run({ resolve: missing });
    expect(code).not.toBe(0);
    expect(out).toContain('node-pty');
    expect(out).toMatch(/npm rebuild node-pty --foreground-scripts/);
  });

  it('fails when node-pty resolves but its native addon does not load', () => {
    const { code, out } = run({ loads: () => false });
    expect(code).not.toBe(0);
    expect(out).toMatch(/node-pty.*does not load/);
  });

  it('passes when node-pty resolves and loads', () => {
    expect(run().code).toBe(0);
  });

  it('only warns when node-pty is legitimately optional (Linux, no C toolchain)', () => {
    const { code, out } = run({ resolve: missing, env: {}, hasToolchain: () => false });
    expect(code).toBe(0);
    expect(out).toContain('node-pty');
  });

  it('honours an explicit opt-out even where it would be required', () => {
    const { code } = run({ resolve: missing, env: { AGENT_HUB_REQUIRE_NODE_PTY: '0' } });
    expect(code).toBe(0);
  });
});

describe('nodePtyRequirement', () => {
  const base = { env: {}, platform: 'linux', hasToolchain: () => false };

  it('is required on macOS and Windows, where node-pty ships prebuilds', () => {
    expect(nodePtyRequirement({ ...base, platform: 'darwin' })).toBe(true);
    expect(nodePtyRequirement({ ...base, platform: 'win32' })).toBe(true);
  });

  it('is required on Linux when a C toolchain could have built it', () => {
    expect(nodePtyRequirement({ ...base, hasToolchain: () => true })).toBe(true);
  });

  it('is optional on Linux without a toolchain', () => {
    expect(nodePtyRequirement(base)).toBe(false);
  });

  it('lets the env var force either way', () => {
    expect(nodePtyRequirement({ ...base, env: { AGENT_HUB_REQUIRE_NODE_PTY: '1' } })).toBe(true);
    expect(
      nodePtyRequirement({
        ...base,
        platform: 'darwin',
        env: { AGENT_HUB_REQUIRE_NODE_PTY: '0' },
      }),
    ).toBe(false);
  });
});

describe('nativeModuleLoads', () => {
  const nodePty = REQUIRED_NATIVE_MODULES.find((m) => m.name === 'node-pty');
  const tmps = [];
  afterEach(() => {
    for (const d of tmps.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  /**
   * A fake node-pty whose wrapper always imports (as the real one does on
   * Windows) and whose loader succeeds only for the listed bindings.
   */
  function fakeNodePty(working) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'native-probe-'));
    tmps.push(tmp);
    const dir = path.join(tmp, 'node_modules', 'node-pty');
    fs.mkdirSync(path.join(dir, 'lib'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'node-pty', main: './lib/index.js' }),
    );
    fs.writeFileSync(path.join(dir, 'lib', 'index.js'), 'module.exports = {};');
    fs.writeFileSync(
      path.join(dir, 'lib', 'utils.js'),
      `exports.loadNativeModule = (n) => { if (!${JSON.stringify(working)}.includes(n)) throw new Error('Failed to load native module: ' + n + '.node'); };`,
    );
    fs.writeFileSync(path.join(tmp, 'package.json'), '{}');
    return tmp;
  }

  it('fails on Windows when the wrapper imports but the conpty addon does not load', () => {
    const cwd = fakeNodePty(['pty']);
    expect(nativeModuleLoads(nodePty, { cwd, platform: 'win32' })).toBe(false);
  });

  it('passes on Windows when the conpty addon loads', () => {
    const cwd = fakeNodePty(['conpty']);
    expect(nativeModuleLoads(nodePty, { cwd, platform: 'win32' })).toBe(true);
  });

  it('loads the pty addon on other platforms', () => {
    expect(nativeModuleLoads(nodePty, { cwd: fakeNodePty(['conpty']), platform: 'linux' })).toBe(
      false,
    );
    expect(nativeModuleLoads(nodePty, { cwd: fakeNodePty(['pty']), platform: 'darwin' })).toBe(
      true,
    );
  });
});

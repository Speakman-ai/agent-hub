/**
 * Fail the install when a native module the server needs is missing.
 *
 * node-pty is an optionalDependency, so when its `node-gyp rebuild` fails npm
 * drops it without an error and the install "succeeds". The breakage then
 * surfaces much later as `Cannot find module 'node-pty'` in typecheck or as
 * failing Terminal tests. This check runs right after the server install
 * (server `postinstall`, Finalize `build` job, server Dockerfile) and stops
 * there with the module name and the command that shows the build error.
 *
 * node-pty stays optional because one environment legitimately lacks it: Linux
 * without a C toolchain (session images), where node-pty has no prebuild and
 * `ensure-native-modules.mjs` may not find a donor. Everywhere a build or a
 * prebuild should have produced it, it is required:
 *   - macOS and Windows: node-pty ships prebuilds.
 *   - Linux with `make` and a C++ compiler: node-gyp could have built it, so a
 *     missing module means the build broke.
 * AGENT_HUB_REQUIRE_NODE_PTY=1 forces the requirement (CI), =0 waives it.
 */
import { createRequire } from 'module';
import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const serverDir = path.join(root, 'server');

function envFlag(value) {
  if (value == null || value === '') return null;
  return !/^(0|false|off|no)$/i.test(value.trim());
}

function onPath(cmd, env = process.env) {
  const dirs = (env.PATH ?? '').split(path.delimiter).filter(Boolean);
  return dirs.some((d) => {
    try {
      fs.accessSync(path.join(d, cmd), fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

/** True when node-gyp could compile a native addon here. */
export function hasCToolchain(env = process.env) {
  return onPath('make', env) && ['c++', 'g++', 'clang++'].some((c) => onPath(c, env));
}

/** Whether a missing node-pty fails the check (true) or only warns (false). */
export function nodePtyRequirement({
  env = process.env,
  platform = process.platform,
  hasToolchain = () => hasCToolchain(env),
} = {}) {
  const forced = envFlag(env.AGENT_HUB_REQUIRE_NODE_PTY);
  if (forced != null) return forced;
  if (platform === 'darwin' || platform === 'win32') return true;
  return hasToolchain();
}

export const REQUIRED_NATIVE_MODULES = [
  {
    name: 'node-pty',
    feature: 'the Terminal',
    required: nodePtyRequirement,
    // `require('node-pty')` alone is not enough: on Windows the conpty addon
    // loads only when a terminal is constructed. Load each platform's addon
    // through node-pty's own loader (lib/utils.js, next to its main).
    nativeBindings: (platform) => (platform === 'win32' ? ['conpty'] : ['pty']),
    loaderModule: 'utils.js',
  },
];

function defaultResolve(name) {
  return createRequire(path.join(serverDir, 'package.json')).resolve(name);
}

/**
 * Script that requires `mod` and then loads each native binding through the
 * package's own loader, so a wrapper that imports fine while its addon is
 * missing or ABI-incompatible still fails.
 */
export function nativeProbeScript(mod, platform = process.platform) {
  const bindings = mod.nativeBindings ? mod.nativeBindings(platform) : [];
  const lines = [`const path = require('path');`, `require(${JSON.stringify(mod.name)});`];
  if (bindings.length && mod.loaderModule) {
    lines.push(
      `const main = require.resolve(${JSON.stringify(mod.name)});`,
      `const loader = require(path.join(path.dirname(main), ${JSON.stringify(mod.loaderModule)}));`,
      `for (const b of ${JSON.stringify(bindings)}) loader.loadNativeModule(b);`,
    );
  }
  return lines.join('\n');
}

/** Run the probe in a child so a bad `.node` cannot crash this process. */
export function nativeModuleLoads(mod, { cwd = serverDir, platform = process.platform } = {}) {
  const res = spawnSync(process.execPath, ['-e', nativeProbeScript(mod, platform)], {
    cwd,
    stdio: 'ignore',
  });
  return res.status === 0;
}

/**
 * Check every native module the server needs. Returns the exit code: 1 when a
 * required module is missing or does not load, 0 otherwise. All I/O is
 * injectable so tests never touch a real native addon.
 */
export function checkNativeModules({
  modules = REQUIRED_NATIVE_MODULES,
  resolve = defaultResolve,
  loads = (mod) => nativeModuleLoads(mod, { platform }),
  env = process.env,
  platform = process.platform,
  hasToolchain,
  log = console.error,
} = {}) {
  let failed = false;
  for (const mod of modules) {
    let problem = null;
    try {
      resolve(mod.name);
      if (!loads(mod)) problem = 'is installed but its native addon does not load';
    } catch {
      problem = 'is not installed (npm drops an optional dependency whose build fails)';
    }
    if (!problem) continue;

    const required = mod.required({ env, platform, hasToolchain });
    const fix = [
      `  See the build error:  cd server && npm rebuild ${mod.name} --foreground-scripts`,
      '  Full install log:     the path npm printed under "A complete log of this run", or ~/.npm/_logs/',
    ];
    if (required) {
      failed = true;
      log(
        [
          `[native] ${mod.name} ${problem}. The server needs it for ${mod.feature}.`,
          ...fix,
          '  Set AGENT_HUB_REQUIRE_NODE_PTY=0 to install without it.',
        ].join('\n'),
      );
    } else {
      log(
        `[native] ${mod.name} ${problem}; no C toolchain here, so ${mod.feature} will be disabled.`,
      );
    }
  }
  return failed ? 1 : 0;
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedPath === fileURLToPath(import.meta.url)) process.exit(checkNativeModules());

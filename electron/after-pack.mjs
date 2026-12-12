/**
 * electron-builder afterPack hook. Runs on the unpacked app before code signing, so
 * anything changed here is covered by the signature.
 *
 * - Packaging drops the execute bit on node-pty's spawn-helper (it shipped as 0644),
 *   so every terminal fails with `posix_spawnp failed`. Set it to 0755.
 * - Re-apply the node-pty asar path fix in case the packaged copy came from an install
 *   that skipped postinstall (`npm ci --ignore-scripts`). An unrecognized node-pty
 *   fails the build rather than shipping a broken terminal.
 * - Drop onnxruntime-node binaries for other platforms and the browser-only
 *   onnxruntime-web package (local embeddings; see server/scripts/prune-onnxruntime.mjs).
 * - Drop node-pty prebuilds for other operating systems. node-pty ships macOS and
 *   Windows binaries in every install; a Linux package has no use for them and a
 *   macOS one would otherwise carry Windows executables. The server tree is
 *   unpacked from app.asar, where electron-builder's `files` excludes do not reach.
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

// Loaded by URL: the patch lives with the install scripts, outside electron's tsconfig rootDir.
const PATCH_MODULE = new URL('../scripts/lib/node-pty-asar-patch.mjs', import.meta.url).href;
const PRUNE_ONNX_MODULE = new URL('../server/scripts/prune-onnxruntime.mjs', import.meta.url).href;

/**
 * onnxruntime-node stopped publishing macOS x64 binaries after 1.22.0, while
 * Transformers.js pulls a newer one. The macOS release stages 1.22.0 here
 * (`stageOnnxRuntimeForMacX64` in release-mac.mjs) and the x64 package swaps
 * it in. Transformers.js only uses the InferenceSession/Tensor API, which 1.22
 * serves (checked against the Linux build of the same package).
 */
export const DARWIN_X64_ONNXRUNTIME_VERSION = '1.22.0';
export const DARWIN_X64_ONNXRUNTIME_STAGE = fileURLToPath(
  new URL('../release/.onnxruntime-darwin-x64', import.meta.url),
);

export const SPAWN_HELPER_MODE = 0o755;

/** Every `node_modules/node-pty` directory under `root`. Symlinks are not followed. */
export function findNodePtyDirs(root) {
  const out = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const full = path.join(dir, entry.name);
      if (entry.name === 'node-pty' && path.basename(dir) === 'node_modules') {
        out.push(full);
        continue;
      }
      walk(full);
    }
  };
  walk(root);
  return out;
}

/** Every regular file named `spawn-helper` under a node-pty directory. */
export function findSpawnHelpers(nodePtyDir) {
  const out = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name === 'spawn-helper') out.push(full);
    }
  };
  walk(nodePtyDir);
  return out;
}

/**
 * Remove `prebuilds/<os>-<arch>` directories whose OS is not `platform` (a Node
 * platform name: darwin, win32, linux). Returns the removed directories.
 */
export function pruneForeignPrebuilds(nodePtyDir, platform) {
  const prebuilds = path.join(nodePtyDir, 'prebuilds');
  let entries;
  try {
    entries = fs.readdirSync(prebuilds, { withFileTypes: true });
  } catch {
    return [];
  }
  const removed = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(`${platform}-`)) continue;
    const dir = path.join(prebuilds, entry.name);
    fs.rmSync(dir, { recursive: true, force: true });
    removed.push(dir);
  }
  return removed;
}

/**
 * Fix every node-pty under `appOutDir`. Returns what changed; throws when a node-pty
 * copy can't be patched.
 */
export async function prepareNodePtyForPackaging(appOutDir, log = console.log, platform = null) {
  const { nodePtyAsarPatchOk, patchNodePtyAsarPaths } = await import(PATCH_MODULE);
  const dirs = findNodePtyDirs(appOutDir);
  const helpers = [];
  const pruned = [];
  for (const dir of dirs) {
    if (platform) pruned.push(...pruneForeignPrebuilds(dir, platform));
    const results = patchNodePtyAsarPaths(dir);
    if (!nodePtyAsarPatchOk(results)) {
      const detail = results.map((r) => `${r.file}: ${r.status}`).join(', ');
      throw new Error(
        `afterPack: cannot apply the node-pty asar path fix in ${dir} (${detail}). Update scripts/lib/node-pty-asar-patch.mjs for this node-pty version.`,
      );
    }
    for (const helper of findSpawnHelpers(dir)) {
      fs.chmodSync(helper, SPAWN_HELPER_MODE);
      helpers.push(helper);
    }
  }
  log(
    `afterPack: prepared ${dirs.length} node-pty copies, ${helpers.length} spawn-helpers set to 0755, ` +
      `${pruned.length} prebuilds for other platforms removed`,
  );
  return { dirs, helpers, pruned };
}

// electron-builder's `Arch` enum, by value.
const BUILDER_ARCH_NAMES = { 0: 'ia32', 1: 'x64', 2: 'armv7l', 3: 'arm64' };

/**
 * Node arch name for an electron-builder `Arch` value, or null for a universal
 * (or unknown) build, which must keep every CPU's binaries.
 */
export function builderArchName(arch) {
  return BUILDER_ARCH_NAMES[arch] ?? null;
}

/**
 * Drop local-embedding runtime files the packaged app can't use: onnxruntime-node
 * binaries for other platforms and the browser-only onnxruntime-web package.
 */
export async function pruneOnnxRuntimeForPackaging(appOutDir, platform, arch, log = console.log) {
  const { pruneOnnxRuntime } = await import(PRUNE_ONNX_MODULE);
  const removed = pruneOnnxRuntime(appOutDir, platform, arch);
  log(
    `afterPack: removed ${removed.length} onnxruntime paths not needed on ${platform}/${arch ?? 'universal'}`,
  );
  return removed;
}

/** Every `node_modules/onnxruntime-node` directory under `root`. */
function findOnnxRuntimeDirs(root) {
  const out = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const full = path.join(dir, entry.name);
      if (entry.name === 'onnxruntime-node' && path.basename(dir) === 'node_modules')
        out.push(full);
      else walk(full);
    }
  };
  walk(root);
  return out;
}

/** The binding directory for `platform/arch` in an onnxruntime-node package, or null. */
function onnxBindingDir(pkgDir, platform, arch) {
  const bin = path.join(pkgDir, 'bin');
  let napis = [];
  try {
    napis = fs.readdirSync(bin);
  } catch {
    return null;
  }
  for (const napi of napis) {
    const dir = path.join(bin, napi, platform, arch);
    if (fs.existsSync(path.join(dir, 'onnxruntime_binding.node'))) return dir;
  }
  return null;
}

/**
 * Replace each packaged onnxruntime-node that has no binary for the target
 * with the staged copy (its own onnxruntime-common nested inside). Only the
 * macOS x64 package needs this today. Returns the replaced directories.
 */
export function substituteOnnxRuntimeForTarget(
  appOutDir,
  platform,
  arch,
  stage = DARWIN_X64_ONNXRUNTIME_STAGE,
) {
  if (platform !== 'darwin' || arch !== 'x64') return [];
  const staged = path.join(stage, 'node_modules/onnxruntime-node');
  const stagedCommon = path.join(stage, 'node_modules/onnxruntime-common');
  const replaced = [];
  for (const pkg of findOnnxRuntimeDirs(appOutDir)) {
    if (onnxBindingDir(pkg, platform, arch)) continue;
    if (!onnxBindingDir(staged, platform, arch) || !fs.existsSync(stagedCommon)) {
      throw new Error(
        `afterPack: ${pkg} has no darwin/x64 binary and no staged onnxruntime-node@${DARWIN_X64_ONNXRUNTIME_VERSION} at ${stage}. Run stageOnnxRuntimeForMacX64 (electron/release-mac.mjs) before packaging.`,
      );
    }
    fs.rmSync(pkg, { recursive: true, force: true });
    fs.cpSync(staged, pkg, { recursive: true });
    fs.cpSync(stagedCommon, path.join(pkg, 'node_modules/onnxruntime-common'), {
      recursive: true,
    });
    replaced.push(pkg);
  }
  return replaced;
}

/**
 * Fail the build when a packaged onnxruntime-node has no binding and runtime
 * library for the target CPU: the local embedding worker could never load.
 * `arch: null` (universal) needs both macOS CPUs. Returns the checked dirs.
 */
export function assertOnnxRuntimeForTarget(appOutDir, platform, arch) {
  const arches = arch ? [arch] : ['x64', 'arm64'];
  const checked = [];
  for (const pkg of findOnnxRuntimeDirs(appOutDir)) {
    for (const cpu of arches) {
      const dir = onnxBindingDir(pkg, platform, cpu);
      const lib =
        dir && fs.readdirSync(dir).some((f) => /^(lib)?onnxruntime[.\w-]*\.(dylib|so|dll)/.test(f));
      if (!dir || !lib) {
        throw new Error(
          `afterPack: ${pkg} has no ${platform}/${cpu} onnxruntime binding and library; the packaged app cannot run the local embedding model.`,
        );
      }
      checked.push(dir);
    }
  }
  return checked;
}

/** Every `node_modules/sharp` directory under `root`. */
function findSharpDirs(root) {
  const out = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const full = path.join(dir, entry.name);
      if (entry.name === 'sharp' && path.basename(dir) === 'node_modules') out.push(full);
      else walk(full);
    }
  };
  walk(root);
  return out;
}

/**
 * Transformers.js (local embeddings) requires sharp at load, and sharp loads
 * `@img/sharp-<platform>-<arch>` from its own node_modules. npm installs only
 * the build host's, so a package for another CPU would ship a worker that
 * fails before loading the model. Fail the build instead. `arch: null`
 * (universal) needs both macOS CPUs. Returns the binaries it checked.
 */
export function assertSharpForTarget(appOutDir, platform, arch) {
  const arches = arch ? [arch] : ['x64', 'arm64'];
  const checked = [];
  for (const sharpDir of findSharpDirs(appOutDir)) {
    for (const cpu of arches) {
      const name = `sharp-${platform}-${cpu}`;
      const pkg = path.join(path.dirname(sharpDir), '@img', name);
      if (!fs.existsSync(path.join(pkg, 'package.json'))) {
        throw new Error(
          `afterPack: ${sharpDir} has no @img/${name}; the packaged app cannot load the local embedding model. Install it before packaging (see installCrossPlatformSharpForMac in electron/release-mac.mjs).`,
        );
      }
      checked.push(pkg);
    }
  }
  return checked;
}

/** electron-builder resolves the named `afterPack` export. */
export async function afterPack(context) {
  const platform = context.electronPlatformName ?? null;
  await prepareNodePtyForPackaging(context.appOutDir, console.log, platform);
  if (platform) {
    const arch = builderArchName(context.arch);
    substituteOnnxRuntimeForTarget(context.appOutDir, platform, arch);
    await pruneOnnxRuntimeForPackaging(context.appOutDir, platform, arch);
    assertOnnxRuntimeForTarget(context.appOutDir, platform, arch);
    assertSharpForTarget(context.appOutDir, platform, arch);
  }
}

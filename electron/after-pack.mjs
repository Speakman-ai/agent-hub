/**
 * electron-builder afterPack hook. Runs on the unpacked app before code signing, so
 * anything changed here is covered by the signature.
 *
 * - Packaging drops the execute bit on node-pty's spawn-helper (it shipped as 0644),
 *   so every terminal fails with `posix_spawnp failed`. Set it to 0755.
 * - Re-apply the node-pty asar path fix in case the packaged copy came from an install
 *   that skipped postinstall (`npm ci --ignore-scripts`). An unrecognized node-pty
 *   fails the build rather than shipping a broken terminal.
 * - Drop node-pty prebuilds for other operating systems. node-pty ships macOS and
 *   Windows binaries in every install; a Linux package has no use for them and a
 *   macOS one would otherwise carry Windows executables. The server tree is
 *   unpacked from app.asar, where electron-builder's `files` excludes do not reach.
 */
import fs from 'fs';
import path from 'path';

// Loaded by URL: the patch lives with the install scripts, outside electron's tsconfig rootDir.
const PATCH_MODULE = new URL('../scripts/lib/node-pty-asar-patch.mjs', import.meta.url).href;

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

/** electron-builder resolves the named `afterPack` export. */
export async function afterPack(context) {
  await prepareNodePtyForPackaging(
    context.appOutDir,
    console.log,
    context.electronPlatformName ?? null,
  );
}

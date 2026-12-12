/**
 * Trim the local-embedding runtime that `@huggingface/transformers` pulls in.
 *
 * - onnxruntime-node ships native binaries for every OS and CPU in one npm
 *   package (~290 MB). A build only needs its own `bin/napi-vN/<os>/<arch>` folder.
 * - onnxruntime-web (~140 MB) is for browsers. Transformers.js's Node build
 *   inlines what it needs and loads onnxruntime-node, so the package itself is
 *   never required on the server.
 *
 * Used by the server Dockerfile (current platform) and Electron's afterPack
 * hook (target platform). Runs on any directory tree holding node_modules.
 *
 * CLI: node server/scripts/prune-onnxruntime.mjs <root> [platform] [arch]
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

/** Every `node_modules/<name>` directory under `root`. Symlinks are not followed. */
export function findPackageDirs(root, name) {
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
      if (entry.name === name && path.basename(dir) === 'node_modules') {
        out.push(full);
        continue;
      }
      walk(full);
    }
  };
  walk(root);
  return out;
}

/**
 * Remove onnxruntime-node binaries for other platforms and the onnxruntime-web
 * package. `platform` / `arch` use Node's names (darwin, linux, win32 / x64,
 * arm64); `arch: null` keeps every CPU of the platform (a universal build).
 * Returns the removed paths.
 */
export function pruneOnnxRuntime(root, platform = process.platform, arch = process.arch) {
  const removed = [];
  const rm = (p) => {
    fs.rmSync(p, { recursive: true, force: true });
    removed.push(p);
  };
  for (const pkg of findPackageDirs(root, 'onnxruntime-node')) {
    const bin = path.join(pkg, 'bin');
    let napiDirs;
    try {
      napiDirs = fs.readdirSync(bin, { withFileTypes: true }).filter((e) => e.isDirectory());
    } catch {
      continue;
    }
    for (const napi of napiDirs) {
      const napiDir = path.join(bin, napi.name);
      for (const os of fs.readdirSync(napiDir, { withFileTypes: true })) {
        if (!os.isDirectory()) continue;
        const osDir = path.join(napiDir, os.name);
        if (os.name !== platform) {
          rm(osDir);
          continue;
        }
        for (const cpu of fs.readdirSync(osDir, { withFileTypes: true })) {
          if (arch && cpu.isDirectory() && cpu.name !== arch) rm(path.join(osDir, cpu.name));
        }
      }
    }
  }
  for (const pkg of findPackageDirs(root, 'onnxruntime-web')) rm(pkg);
  return removed;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [root, platform, arch] = process.argv.slice(2);
  if (!root) {
    console.error('usage: prune-onnxruntime.mjs <root> [platform] [arch]');
    process.exit(2);
  }
  const removed = pruneOnnxRuntime(root, platform, arch);
  console.log(`prune-onnxruntime: removed ${removed.length} path(s) under ${root}`);
}

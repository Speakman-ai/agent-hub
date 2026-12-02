/**
 * node-pty rewrites its spawn-helper path with `.replace('app.asar', 'app.asar.unpacked')`.
 * The packaged server already runs from `app.asar.unpacked/server`, so that turns the
 * path into `app.asar.unpacked.unpacked/...`, which does not exist, and every macOS
 * terminal fails with `posix_spawnp failed`. No node-pty release fixes it, so the
 * install (postinstall) and packaging (electron-builder afterPack) steps rewrite the
 * call to skip paths that are already unpacked.
 */
import fs from 'fs';
import path from 'path';

/** Files in node-pty's `lib/` that rewrite asar paths, relative to the package root. */
export const NODE_PTY_ASAR_FILES = [
  path.join('lib', 'unixTerminal.js'),
  path.join('lib', 'windowsConoutConnection.js'),
];

const UNPATCHED_RE = /\.replace\((['"])(app|node_modules)\.asar\1,\s*(['"])\2\.asar\.unpacked\3\)/g;
const PATCHED_RE = /\.replace\(\/(app|node_modules)\\\.asar\(\?!\\\.unpacked\)\/,/;

/**
 * Rewrite node-pty's asar replace calls in `source`.
 * Returns `{ source, status }` where status is `patched` (changed now),
 * `already-patched`, or `unrecognized` (no asar rewrite found at all).
 */
export function patchNodePtyAsarSource(source) {
  let changed = false;
  const next = source.replace(UNPATCHED_RE, (_match, _q, prefix) => {
    changed = true;
    return `.replace(/${prefix}\\.asar(?!\\.unpacked)/, '${prefix}.asar.unpacked')`;
  });
  if (changed) return { source: next, status: 'patched' };
  if (PATCHED_RE.test(source)) return { source, status: 'already-patched' };
  return { source, status: 'unrecognized' };
}

/**
 * Patch the node-pty install at `moduleDir`. Returns one entry per file that exists:
 * `{ file, status }`. `unixTerminal.js` must exist and must carry the rewrite; a
 * missing or unrecognized one means a node-pty upgrade changed the code, and the
 * caller decides whether that is fatal.
 */
export function patchNodePtyAsarPaths(moduleDir) {
  const results = [];
  for (const rel of NODE_PTY_ASAR_FILES) {
    const file = path.join(moduleDir, rel);
    if (!fs.existsSync(file)) {
      if (rel === NODE_PTY_ASAR_FILES[0]) results.push({ file, status: 'missing' });
      continue;
    }
    const original = fs.readFileSync(file, 'utf8');
    const { source, status } = patchNodePtyAsarSource(original);
    if (status === 'patched') fs.writeFileSync(file, source);
    results.push({ file, status });
  }
  return results;
}

/** True when the patch results leave node-pty's Unix spawn-helper path correct. */
export function nodePtyAsarPatchOk(results) {
  const unix = results.find((r) => r.file.endsWith(NODE_PTY_ASAR_FILES[0]));
  return unix != null && (unix.status === 'patched' || unix.status === 'already-patched');
}

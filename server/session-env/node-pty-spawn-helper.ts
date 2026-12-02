import { accessSync, chmodSync, constants, readFileSync, statSync } from 'fs';
import path from 'path';

/**
 * The spawn-helper path node-pty will actually use. node-pty rewrites
 * `app.asar` to `app.asar.unpacked` on the resolved path; unpatched, that
 * doubles a path that is already unpacked (the packaged server runs from
 * `app.asar.unpacked/server`). The install-time patch makes the rewrite skip
 * unpacked paths. Reading node-pty's own source decides which one applies, so
 * this checks the exact file node-pty will spawn.
 */
export function nodePtySpawnHelperPath(nativeDir: string, unixTerminalSource: string): string {
  const resolved = path.join(nativeDir, 'spawn-helper');
  const patched = /\.replace\(\/app\\\.asar\(\?!\\\.unpacked\)\//.test(unixTerminalSource);
  if (patched) {
    return resolved
      .replace(/app\.asar(?!\.unpacked)/, 'app.asar.unpacked')
      .replace(/node_modules\.asar(?!\.unpacked)/, 'node_modules.asar.unpacked');
  }
  return resolved
    .replace('app.asar', 'app.asar.unpacked')
    .replace('node_modules.asar', 'node_modules.asar.unpacked');
}

/** Locate the spawn-helper beside the loaded binding, or null when node-pty's binding isn't loaded. */
export function resolveNodePtySpawnHelper(
  moduleEntry: string,
  loadedModules: string[],
  readSource: (file: string) => string = (file) => readFileSync(file, 'utf8'),
): string | null {
  const packageRoot = path.resolve(path.dirname(moduleEntry), '..');
  // Use the loaded binding: a broken build/Release may have fallen back to a prebuild.
  const native = loadedModules.find(
    (file) => file.startsWith(`${packageRoot}${path.sep}`) && path.basename(file) === 'pty.node',
  );
  if (!native) return null;
  let source = '';
  try {
    source = readSource(path.join(packageRoot, 'lib', 'unixTerminal.js'));
  } catch {
    // Without the source, assume node-pty's stock rewrite.
  }
  return nodePtySpawnHelperPath(path.dirname(native), source);
}

/** Errno code (or a short reason) for why `helper` can't be executed, or null when it can. */
export function spawnHelperProblem(helper: string): string | null {
  try {
    if (!statSync(helper).isFile()) return 'not a file';
    accessSync(helper, constants.X_OK);
    return null;
  } catch (err) {
    return (
      (err as NodeJS.ErrnoException).code ?? (err instanceof Error ? err.message : String(err))
    );
  }
}

function repairExecuteBit(helper: string): void {
  try {
    const info = statSync(helper);
    if (info.isFile() && !(info.mode & 0o100)) chmodSync(helper, info.mode | 0o100);
  } catch {
    // The caller reports the problem with its errno.
  }
}

/** Repair the macOS launcher shipped without an execute bit by some node-pty packages. */
export function prepareNodePtySpawnHelper(
  moduleEntry: string,
  loadedModules: string[],
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform !== 'darwin') return;
  const helper = resolveNodePtySpawnHelper(moduleEntry, loadedModules);
  if (!helper) return;
  // Inside a signed .app the packaging step owns the mode; changing it here would
  // modify the signed bundle.
  if (!helper.includes(`.app${path.sep}Contents${path.sep}`)) repairExecuteBit(helper);
  const problem = spawnHelperProblem(helper);
  if (!problem) return;
  const doubled = helper.includes('app.asar.unpacked.unpacked')
    ? ' node-pty rewrote an already unpacked path; reinstall the server dependencies so the node-pty asar patch is applied.'
    : " Reinstall the server terminal dependencies or restore the launcher's execute permission.";
  throw new Error(
    `Cannot execute the macOS terminal launcher at ${helper} (${problem}).${doubled}`,
  );
}

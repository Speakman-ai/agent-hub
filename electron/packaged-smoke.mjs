/**
 * packaged-smoke — start a packaged desktop build and check it runs:
 *
 *   1. node-pty loads in the packaged Electron runtime and runs a command in a
 *      pseudo terminal (the terminal and local sessions depend on it);
 *   2. better-sqlite3 loads the Electron-rebuilt binary;
 *   3. the app launches, its bundled server answers /api/health, and it exits.
 *
 *   node electron/packaged-smoke.mjs [--dir release/linux-unpacked]
 *
 * Linux needs a display: run it under `xvfb-run -a`. The release workflow
 * runs this on each platform before uploading anything.
 */
import { spawn, spawnSync } from 'child_process';
import { existsSync, mkdtempSync, rmSync } from 'fs';
import { createServer } from 'net';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { fileURLToPath } from 'url';
import { PRODUCT_NAME, ROOT } from './release-shared.mjs';

/** electron-builder's unpacked output dir per platform (x64). */
export function defaultUnpackedDir(platform) {
  if (platform === 'win32') return join(ROOT, 'release', 'win-unpacked');
  if (platform === 'linux') return join(ROOT, 'release', 'linux-unpacked');
  throw new Error(`No packaged smoke test for ${platform}`);
}

/** The app executable inside an unpacked build. */
export function packagedExecutable(dir, platform) {
  if (platform === 'win32') return join(dir, `${PRODUCT_NAME}.exe`);
  // Matches linux.executableName in package.json.
  return join(dir, 'agent-hub');
}

/** `resources/app.asar.unpacked`, where the server and native modules live. */
export function unpackedResources(dir) {
  return join(dir, 'resources', 'app.asar.unpacked');
}

/**
 * Script for `ELECTRON_RUN_AS_NODE=1 <app> -e <script>`: load node-pty from
 * the packaged server, run one command in a pty, print its output and exit 0
 * only when the marker comes back. Exercises the native binary, the
 * spawn-helper on Unix and conpty on Windows.
 */
export function ptyCheckScript(unpacked, platform) {
  const ptyPath = join(unpacked, 'server', 'node_modules', 'node-pty');
  const [file, args] =
    platform === 'win32'
      ? ['cmd.exe', ['/d', '/s', '/c', 'echo agent-hub-pty-ok']]
      : ['/bin/sh', ['-c', 'echo agent-hub-pty-ok']];
  return [
    `const pty = require(${JSON.stringify(ptyPath)});`,
    `const p = pty.spawn(${JSON.stringify(file)}, ${JSON.stringify(args)}, { cols: 80, rows: 24, cwd: process.cwd(), env: process.env });`,
    "let out = '';",
    'p.onData((d) => { out += d; });',
    "const timer = setTimeout(() => { console.error('pty timed out: ' + JSON.stringify(out)); process.exit(1); }, 20000);",
    "p.onExit(() => { clearTimeout(timer); const ok = out.includes('agent-hub-pty-ok'); console.log(ok ? 'node-pty ok' : 'node-pty output: ' + JSON.stringify(out)); process.exit(ok ? 0 : 1); });",
  ].join('\n');
}

/** Script that opens an in-memory database with the packaged better-sqlite3. */
export function sqliteCheckScript(unpacked) {
  const modPath = join(unpacked, 'node_modules', 'better-sqlite3');
  return [
    `const Database = require(${JSON.stringify(modPath)});`,
    "const row = new Database(':memory:').prepare('select 41 + 1 as n').get();",
    "if (row.n !== 42) { console.error('better-sqlite3 returned ' + JSON.stringify(row)); process.exit(1); }",
    "console.log('better-sqlite3 ok');",
  ].join('\n');
}

/**
 * Env for the launched app: a throwaway profile and a free port, so the smoke
 * test never touches a real install's data.
 */
export function smokeEnv(base, { platform, profileDir, port }) {
  const env = { ...base, AGENT_HUB_PORT: String(port), AGENT_HUB_DISABLE_AUTO_UPDATE: '1' };
  delete env.ELECTRON_RUN_AS_NODE;
  if (platform === 'win32') env.APPDATA = profileDir;
  else env.XDG_CONFIG_HOME = profileDir;
  return env;
}

/** Launch args. CI Linux has no usable Chromium sandbox (no setuid helper, userns restricted). */
export function launchArgs(platform) {
  return platform === 'linux' ? ['--no-sandbox'] : [];
}

function freePort() {
  return new Promise((res, rej) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', rej);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => res(port));
    });
  });
}

/** Poll `url` until it answers 200 or `timeoutMs` passes. */
export async function waitForHealth(
  url,
  { timeoutMs, intervalMs = 1000, fetchImpl = fetch, exited = () => false },
) {
  const deadline = Date.now() + timeoutMs;
  let last = 'no answer';
  while (Date.now() < deadline) {
    if (exited()) throw new Error('The app exited before its server answered');
    try {
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(5000) });
      if (res.status === 200) return;
      last = `HTTP ${res.status}`;
    } catch (err) {
      last = err instanceof Error ? err.message : String(err);
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`${url} did not answer within ${Math.round(timeoutMs / 1000)}s (last: ${last})`);
}

function runNodeScript(exe, script, label) {
  const result = spawnSync(exe, ['-e', script], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    encoding: 'utf8',
    timeout: 60_000,
    windowsHide: true,
  });
  process.stdout.write(result.stdout || '');
  process.stderr.write(result.stderr || '');
  if (result.status !== 0) {
    throw new Error(`${label} check failed (exit ${result.status ?? result.signal ?? 'error'})`);
  }
}

function killTree(child, platform) {
  if (child.exitCode !== null || child.pid == null) return;
  if (platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
  } else {
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {
      child.kill('SIGTERM');
    }
  }
}

export async function main(argv = process.argv.slice(2)) {
  const platform = process.platform;
  const i = argv.indexOf('--dir');
  const dir = i >= 0 ? resolve(argv[i + 1]) : defaultUnpackedDir(platform);
  const exe = packagedExecutable(dir, platform);
  if (!existsSync(exe)) throw new Error(`Packaged app not found: ${exe}`);
  const unpacked = unpackedResources(dir);

  runNodeScript(exe, ptyCheckScript(unpacked, platform), 'node-pty');
  runNodeScript(exe, sqliteCheckScript(unpacked), 'better-sqlite3');

  const profileDir = mkdtempSync(join(tmpdir(), 'agent-hub-smoke-'));
  const port = await freePort();
  const child = spawn(exe, launchArgs(platform), {
    env: smokeEnv(process.env, { platform, profileDir, port }),
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: platform !== 'win32',
    windowsHide: true,
  });
  let output = '';
  const keep = (chunk) => {
    output = (output + String(chunk)).slice(-20_000);
  };
  child.stdout.on('data', keep);
  child.stderr.on('data', keep);
  let exited = false;
  child.on('exit', () => {
    exited = true;
  });
  try {
    await waitForHealth(`http://127.0.0.1:${port}/api/health`, {
      timeoutMs: 180_000,
      exited: () => exited,
    });
    console.log(`Packaged app started; its server answered on port ${port}`);
  } catch (err) {
    console.error(output);
    throw err;
  } finally {
    killTree(child, platform);
    await new Promise((r) => setTimeout(r, 2000));
    rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  }
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : '';
if (invokedPath === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}

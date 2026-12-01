/**
 * The desktop container image installs its layer through one installer. It is
 * a build-time artifact with no runtime caller in the test suite, so drift
 * between it and the TypeScript constants would only show up in a booted
 * desktop.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { spawnSync } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';
import { DESKTOP_CHROMIUM_CDP_PORT } from './desktop-runtime.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const installer = path.join(here, 'image', 'install-desktop.sh');
const containerDockerfile = path.join(here, 'image', 'Dockerfile');
const read = (p: string) => readFileSync(p, 'utf8');

describe('install-desktop.sh', () => {
  it('installs every tool the computer tool drives', () => {
    const src = read(installer);
    for (const pkg of ['xvfb', 'openbox', 'xdotool', 'scrot', 'x11vnc', 'chromium']) {
      expect(src).toMatch(new RegExp(`\\b${pkg}\\b`));
    }
  });

  it('refuses to run without a known target, before touching apt', () => {
    for (const args of [[], ['--target', 'laptop'], ['--target', 'vm']]) {
      const res = spawnSync('bash', [installer, ...args], { encoding: 'utf8' });
      expect(res.status).toBe(2);
      expect(res.stderr).toContain('--target must be container');
    }
  });

  it('is valid bash', () => {
    expect(spawnSync('bash', ['-n', installer]).status).toBe(0);
  });

  it('opens the DevTools port the approval gate reads, on a non-default profile dir', () => {
    const src = read(installer);
    expect(src).toContain(`CDP_PORT=${DESKTOP_CHROMIUM_CDP_PORT}`);
    expect(src).toContain('--remote-debugging-port=${CDP_PORT}');
    // Chrome 136+ ignores the port on the default user data dir.
    expect(src).toContain('--user-data-dir=');
    // The gate reads frame origins with a Node script inside the desktop.
    expect(src).toMatch(/for bin in [^\n]*\bnode\b/);
  });
  it('pins the password manager on for both browsers, with nothing leaving the box', () => {
    const src = read(installer);
    for (const dir of ['/etc/chromium/policies/managed', '/etc/opt/chrome/policies/managed']) {
      expect(src).toContain(dir);
    }
    const m = src.match(/agent-hub-passwords\.json" <<'EOF'\n([\s\S]*?)\nEOF/);
    expect(m, 'policy heredoc').toBeTruthy();
    expect(JSON.parse(m![1]!)).toEqual({
      PasswordManagerEnabled: true,
      PasswordLeakDetectionEnabled: false,
      SyncDisabled: true,
      BrowserSignin: 0,
    });
  });

  it('installs CJK fonts so Chinese, Japanese and Korean text is not drawn as boxes', () => {
    expect(read(installer)).toMatch(/PACKAGES=\([^)]*\bfonts-noto-cjk\b/);
  });

  it('hides the --no-sandbox warning bar for both browsers', () => {
    const src = read(installer);
    const m = src.match(/agent-hub-flags\.json" <<'EOF'\n([\s\S]*?)\nEOF/);
    expect(m, 'flags policy heredoc').toBeTruthy();
    expect(JSON.parse(m![1]!)).toEqual({ CommandLineFlagSecurityWarningsEnabled: false });
    // Written inside the same loop as the password policy, so both dirs get it.
    expect(src.indexOf('agent-hub-flags.json')).toBeGreaterThan(
      src.indexOf('for dir in /etc/chromium'),
    );
    expect(src.indexOf('agent-hub-flags.json')).toBeLessThan(
      src.indexOf('\ndone', src.indexOf('for dir in /etc/chromium')),
    );
  });
});

describe('desktop container image uses the installer', () => {
  it('the container image runs it with --target container and installs no desktop packages itself', () => {
    const src = read(containerDockerfile);
    expect(src).toContain(
      'COPY server/desktop/image/install-desktop.sh /opt/agent-hub-desktop/install-desktop.sh',
    );
    expect(src).toContain('install-desktop.sh --target container');
    const instructions = src
      .split('\n')
      .filter((l) => !l.startsWith('#'))
      .join('\n');
    expect(instructions).not.toMatch(/\b(xvfb|openbox|xdotool|scrot)\b/);
  });
});

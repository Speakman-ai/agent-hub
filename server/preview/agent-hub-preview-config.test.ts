import { describe, expect, it } from 'vitest';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs';
import { execFileSync } from 'child_process';
import { tmpdir } from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { parseDevServerConfig } from '../dev-server-config.js';
import { createStreamParser } from '../stream-parser.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

interface PreviewSnapshot {
  prEnv?: {
    preview?: { enabled?: boolean; compose?: unknown };
    devServer?: unknown;
  };
}

function readSnapshot(): PreviewSnapshot {
  const raw = readFileSync(path.join(repoRoot, '.agent-hub', 'preview.json'), 'utf8');
  return JSON.parse(raw) as PreviewSnapshot;
}

function parseSnapshotDevServer() {
  const parsed = parseDevServerConfig(readSnapshot().prEnv?.devServer ?? {});
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value;
}

describe('Agent Hub preview config', () => {
  it.each(['', 'remote'])(
    'starts the isolated preview without login when the parent mode is %j',
    (inheritedMode) => {
      // realpath: on macOS tmpdir is a symlink, and $(pwd) in the command resolves it.
      const workspace = realpathSync(mkdtempSync(path.join(tmpdir(), 'hub-preview-start-')));
      try {
        mkdirSync(path.join(workspace, 'server/node_modules'), { recursive: true });
        const binDir = path.join(workspace, 'bin');
        mkdirSync(binDir);
        // Capture the startup environment without booting a server or installing dependencies.
        writeFileSync(
          path.join(binDir, 'npm'),
          '#!/bin/sh\nprintf "%s\\n" "$*" "$AGENT_HUB_MODE" "$AGENT_HUB_DATA_DIR" "$AGENT_HUB_DEFAULT_USERNAME" "$AGENT_HUB_DEFAULT_PASSWORD" "$AGENT_HUB_PREVIEW_FIXTURE" "$CLAUDE_BIN" "${CODEX_BIN:-unset}"\n',
          { mode: 0o755 },
        );
        const output = execFileSync('/bin/sh', ['-c', parseSnapshotDevServer().startCommand], {
          cwd: workspace,
          env: { PATH: binDir, AGENT_HUB_MODE: inheritedMode },
          encoding: 'utf8',
        });
        expect(output.trim().split('\n')).toEqual([
          'run dev',
          'local',
          path.join(workspace, '.agent-hub-preview/data'),
          'admin',
          'password',
          '1',
          path.join(workspace, 'server/preview-fixture/fake-agent-cli.sh'),
          // The stand-in speaks Claude stream-json only; other engines keep their own CLI.
          'unset',
        ]);
      } finally {
        rmSync(workspace, { recursive: true, force: true });
      }
    },
  );

  it('switches to the .nvmrc Node through nvm when nvm is installed', () => {
    // A desktop host's login PATH can put a newer Node first, and `predev`
    // refuses anything but the .nvmrc version.
    const workspace = mkdtempSync(path.join(tmpdir(), 'hub-preview-nvm-'));
    try {
      mkdirSync(path.join(workspace, 'server/node_modules'), { recursive: true });
      const binDir = path.join(workspace, 'bin');
      const nvmBin = path.join(workspace, 'nvm-node/bin');
      const nvmDir = path.join(workspace, 'nvm');
      mkdirSync(binDir);
      mkdirSync(nvmBin, { recursive: true });
      mkdirSync(nvmDir);
      writeFileSync(path.join(binDir, 'npm'), '#!/bin/sh\necho host-npm\n', { mode: 0o755 });
      writeFileSync(path.join(nvmBin, 'npm'), '#!/bin/sh\necho nvm-npm "$*"\n', { mode: 0o755 });
      writeFileSync(
        path.join(nvmDir, 'nvm.sh'),
        `nvm() { echo "nvm $*" >&2; PATH="${nvmBin}:$PATH"; export PATH; }\n`,
      );
      const run = (env: Record<string, string>) =>
        execFileSync('/bin/sh', ['-c', parseSnapshotDevServer().startCommand], {
          cwd: workspace,
          env: { PATH: binDir, ...env },
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        }).trim();

      expect(run({ NVM_DIR: nvmDir })).toBe('nvm-npm run dev');
      expect(run({ NVM_DIR: path.join(workspace, 'missing'), HOME: workspace })).toBe('host-npm');
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('points the Claude CLI at a stand-in whose reply the claude-code parser reads', () => {
    const fake = path.join(repoRoot, 'server/preview-fixture/fake-agent-cli.sh');
    expect(statSync(fake).mode & 0o111).not.toBe(0);
    const out = execFileSync(fake, ['-p', 'hello'], { input: 'hello', encoding: 'utf8' });
    const parser = createStreamParser('claude-code');
    const events = [...parser.feed(out), ...parser.flush()];
    const streamed = events
      .filter((e) => e.type === 'assistant_text' && e.partial)
      .map((e) => (e as { text: string }).text)
      .join('');
    expect(streamed).toContain('preview stand-in agent');
    expect(events.some((e) => e.type === 'result')).toBe(true);
  });

  it('is a devServer config that passes the shared validator', () => {
    const parsed = parseDevServerConfig(readSnapshot().prEnv?.devServer ?? {});
    expect(parsed.ok ? null : parsed.error).toBeNull();
  });

  it('carries no app-wrapping compose block', () => {
    // The compose runtime is being deleted; a leftover `entryService` here
    // would make `startSessionPreview` select it over the dev server. A
    // devServer-only project keeps `preview` as the disabled round-trip slot —
    // `isPreviewConfigured` / `handlePreviewBlock` gate on devServer instead.
    expect(readSnapshot().prEnv?.preview?.compose).toBeUndefined();
  });

  it('exports the nested Hub env from startCommand, not devServer.env', () => {
    const cfg = parseSnapshotDevServer();
    // AGENT_HUB_* is a reserved key namespace the schema rejects in `env`, so
    // the nested Hub's data-dir isolation and API port have to be exported by
    // the start command itself. Losing AGENT_HUB_DATA_DIR would point the
    // preview's Hub at the HOST Hub's SQLite database.
    expect(cfg.startCommand).toContain('AGENT_HUB_PREVIEW=1');
    expect(cfg.startCommand).toContain('AGENT_HUB_DEFAULT_USERNAME=admin');
    expect(cfg.startCommand).toContain('AGENT_HUB_DEFAULT_PASSWORD=password');
    expect(cfg.startCommand).toContain('.agent-hub-preview/data');
    expect(cfg.startCommand).toMatch(/AGENT_HUB_PORT=\d+/);
    expect(cfg.env).toEqual({});
  });

  it('maps the client as primary and pins the API port to the one it exports', () => {
    const cfg = parseSnapshotDevServer();
    const primary = cfg.portMap.find((p) => p.primary);
    expect(primary?.internalPort).toBe(3050);

    // The API portMap entry must match AGENT_HUB_PORT — the runtime maps out
    // exactly the configured ports, so a drifted pair publishes a port nothing
    // is listening on.
    const exported = cfg.startCommand.match(/AGENT_HUB_PORT=(\d+)/)?.[1];
    const api = cfg.portMap.find((p) => !p.primary);
    expect(api?.internalPort).toBe(Number(exported));
  });

  it('keeps the nested API off the outer Hub port', () => {
    // On the host session-env backend the dev server runs in the SAME network
    // namespace as the Hub, which already owns 3051 — reusing it is EADDRINUSE.
    const cfg = parseSnapshotDevServer();
    expect(cfg.startCommand).not.toMatch(/AGENT_HUB_PORT=3051\b/);
  });
});

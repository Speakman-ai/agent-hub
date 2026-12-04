/**
 * Design turns take no Agent changes snapshots: their CLI runs in a design's
 * artifact folder, not a code checkout, and no session's Code mode window
 * shows it. `spawn` is mocked with an in-memory child process.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { PassThrough } from 'stream';
import { DESKTOP_RUNNER_IPC_TURN_SNAPSHOT } from '../shared/utils/desktopRunnerProtocol.js';
import { handleDesignChat, initDesignChat } from './design-chat.js';
import type { AppConfig, DesignWithProjects, Stmts } from './types.js';

const FAKE_CLI = '/fake-cli/claude';

class FakeProc extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  stdin = null;
  pid = undefined;
  kill() {
    return true;
  }
}

const spawned: Array<{ proc: FakeProc; cwd: string }> = [];

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    spawn: vi.fn((bin: string, args: unknown, opts: { cwd: string }) => {
      if (bin !== FAKE_CLI) return (actual.spawn as (...a: unknown[]) => unknown)(bin, args, opts);
      const proc = new FakeProc();
      spawned.push({ proc, cwd: opts.cwd });
      return proc;
    }),
  };
});

vi.mock('./process-groups.js', () => ({ trackChild: vi.fn(), killProcessGroup: vi.fn() }));

vi.mock('./per-user-cli-spawn.js', () => ({
  EngineAuthRequiredError: class EngineAuthRequiredError extends Error {},
  resolveSessionCliSpawnEnv: vi.fn(() => ({})),
}));

vi.mock('./designs-store.js', () => ({
  appendDesignMessage: vi.fn((designId: string, role: string, content: string) => ({
    id: `${role}-msg`,
    design_id: designId,
    role,
    content,
  })),
  listDesignMessages: vi.fn(() => []),
  listDesignFiles: vi.fn(() => []),
}));

const tmpRoot = mkdtempSync(path.join(tmpdir(), 'design-snap-'));
const originalSend = process.send;

afterEach(() => {
  process.send = originalSend;
});

describe('design turn snapshots', () => {
  it('sends no snapshot request for a design turn', async () => {
    // The bundled server reaches Electron main over process.send.
    const send = vi.fn((_msg: unknown) => true);
    process.send = send as unknown as typeof process.send;
    const design = {
      id: 'design-1',
      name: 'Landing',
      imported_session_id: null,
      agent_engine: 'claude-code',
      agent_model: null,
      engine_session_id: null,
      linkedProjects: [],
    } as unknown as DesignWithProjects;
    initDesignChat({
      stmts: { updateDesignEngineSessionId: { run: vi.fn() } } as unknown as Stmts,
      broadcast: vi.fn(),
      getClaudeBin: () => FAKE_CLI,
      getCursorBin: () => FAKE_CLI,
      getGeminiBin: () => FAKE_CLI,
      getCodexBin: () => FAKE_CLI,
      getGrokBin: () => FAKE_CLI,
      getConfig: () =>
        ({
          defaultTimeoutMs: 60_000,
          engineValidModels: { 'claude-code': ['m'] },
          engineDefaultModels: { 'claude-code': 'm' },
          defaultModel: 'm',
          allValidModels: ['m'],
        }) as unknown as AppConfig,
      getDesign: () => design,
      getDesignsRoot: () => tmpRoot,
      getDefaultSkillsDir: () => tmpRoot,
    });

    const turn = handleDesignChat(null, { designId: 'design-1', content: 'make it blue' });
    const start = Date.now();
    while (spawned.length === 0 && Date.now() - start < 5_000) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(spawned[0]?.cwd).toBe(path.join(tmpRoot, 'design-1'));
    const { proc } = spawned[0]!;
    proc.stdout.write(`${JSON.stringify({ type: 'result', result: 'done' })}\n`);
    proc.stdout.end();
    proc.stderr.end();
    proc.emit('close', 0);
    await turn;

    const snapshotMessages = send.mock.calls.filter(
      ([m]) => (m as { type?: string } | null)?.type === DESKTOP_RUNNER_IPC_TURN_SNAPSHOT,
    );
    expect(snapshotMessages).toEqual([]);
    rmSync(tmpRoot, { recursive: true, force: true });
  });
});

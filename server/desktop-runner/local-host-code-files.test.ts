/**
 * The machine side of the browser Code view: a desktop-run session's files
 * are read and saved in its folder on this computer.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createLocalRunnerHost,
  DESKTOP_RUNNER_IPC_IN,
  type HostOutboundMessage,
  type HostSessionRow,
  type LocalRunnerHostDeps,
} from './local-host.js';
import { contentVersion } from '../session-code-files.js';

const HUB = 'https://hub.example.com';
let folder: string;

beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-code-files-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: folder, stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 'T');
  fs.writeFileSync(path.join(folder, 'a.txt'), 'one\n');
  git('add', '.');
  git('commit', '-q', '-m', 'base');
});

afterEach(() => fs.rmSync(folder, { recursive: true, force: true }));

function host(
  sessionKnown = true,
  isFolderBusy?: (folder: string) => boolean,
  hasRunningShellIn?: (folder: string) => boolean,
  setSessionBaseBranch?: LocalRunnerHostDeps['setSessionBaseBranch'],
) {
  const sessions = new Map<string, HostSessionRow>(
    sessionKnown
      ? [['cloud-s1', { id: 'cloud-s1', agent_id: 'local-dev', engine: 'codex', model: 'gpt' }]]
      : [],
  );
  const sent: HostOutboundMessage[] = [];
  const deps: LocalRunnerHostDeps = {
    getProjects: () => [
      {
        id: 'local-proj',
        cwd: folder,
        agents: [{ id: 'local-dev', role: 'dev', engine: 'codex' }],
        remoteLink: { hubId: 'hub-1', hubUrl: HUB, projectId: 'cloud-proj' },
      },
    ],
    getSession: (id) => sessions.get(id),
    createSession: vi.fn(),
    setSessionEngine: vi.fn(),
    setEngineSessionId: vi.fn(),
    isKnownEngine: () => true,
    defaultModel: (e) => `${e}-default`,
    handleChat: vi.fn(async () => {}),
    handleCancel: vi.fn(),
    isSessionBusy: () => false,
    addBroadcastTap: () => () => {},
    setSystemPrompt: vi.fn(),
    clearSystemPrompt: vi.fn(),
    ptyHost: { attach: vi.fn(), get: vi.fn() },
    send: (msg) => sent.push(msg as HostOutboundMessage),
    logger: { warn: () => {} },
    ...(isFolderBusy ? { isFolderBusy } : {}),
    ...(hasRunningShellIn ? { hasRunningShellIn } : {}),
    ...(setSessionBaseBranch ? { setSessionBaseBranch } : {}),
  };
  const runner = createLocalRunnerHost(deps);
  const ask = async (op: Record<string, unknown>) => {
    const requestId = `r${sent.length}`;
    runner.handleMessage({
      type: DESKTOP_RUNNER_IPC_IN,
      hubUrl: HUB,
      hubId: 'hub-1',
      frame: {
        type: 'code-files',
        requestId,
        sessionId: 'cloud-s1',
        remoteProjectId: 'cloud-proj',
        ...op,
      },
    });
    await vi.waitFor(() =>
      expect(sent.some((m) => (m.frame as { requestId?: string }).requestId === requestId)).toBe(
        true,
      ),
    );
    return sent.find((m) => (m.frame as { requestId?: string }).requestId === requestId)!.frame as {
      type: string;
      status: number;
      body: Record<string, unknown>;
    };
  };
  return { ask };
}

describe('code-files on the machine', () => {
  it('reads and saves in the session folder, refusing a stale version', async () => {
    const { ask } = host();
    const read = await ask({ op: 'read', path: 'a.txt' });
    expect(read).toMatchObject({ type: 'code-files-result', status: 200 });
    expect(read.body).toMatchObject({ content: 'one\n', version: contentVersion('one\n') });

    const saved = await ask({
      op: 'write',
      path: 'a.txt',
      content: 'two\n',
      version: read.body.version,
    });
    expect(saved.status).toBe(200);
    expect(fs.readFileSync(path.join(folder, 'a.txt'), 'utf8')).toBe('two\n');

    const stale = await ask({
      op: 'write',
      path: 'a.txt',
      content: 'three\n',
      version: read.body.version,
    });
    expect(stale.status).toBe(409);
    expect(fs.readFileSync(path.join(folder, 'a.txt'), 'utf8')).toBe('two\n');

    const changes = await ask({ op: 'changes', baseBranch: 'main' });
    expect(changes.body.files).toEqual([expect.objectContaining({ path: 'a.txt' })]);
  });

  it('refuses a save while another session of this computer runs in the folder', async () => {
    const asked: string[] = [];
    const { ask } = host(true, (f) => {
      asked.push(f);
      return true;
    });
    const read = await ask({ op: 'read', path: 'a.txt' });
    const saved = await ask({
      op: 'write',
      path: 'a.txt',
      content: 'two\n',
      version: read.body.version,
    });
    expect(saved).toMatchObject({ status: 409, body: { error: 'agent_running' } });
    expect(asked).toEqual([folder]);
    expect(fs.readFileSync(path.join(folder, 'a.txt'), 'utf8')).toBe('one\n');
  });

  it('refuses a save while a background shell of this computer runs in the folder', async () => {
    let shellRunning = true;
    const { ask } = host(true, undefined, (f) => shellRunning && f === folder);
    const read = await ask({ op: 'read', path: 'a.txt' });
    const save = () =>
      ask({ op: 'write', path: 'a.txt', content: 'two\n', version: read.body.version });
    expect(await save()).toMatchObject({
      status: 409,
      body: { error: 'background_shell_running' },
    });
    expect(fs.readFileSync(path.join(folder, 'a.txt'), 'utf8')).toBe('one\n');

    shellRunning = false;
    expect((await save()).status).toBe(200);
    expect(fs.readFileSync(path.join(folder, 'a.txt'), 'utf8')).toBe('two\n');
  });

  it('remembers the target branch the Hub names, for the local Changes pane', async () => {
    const setSessionBaseBranch = vi.fn();
    const { ask } = host(true, undefined, undefined, setSessionBaseBranch);
    await ask({ op: 'changes', baseBranch: 'release/2.0' });
    expect(setSessionBaseBranch).toHaveBeenLastCalledWith('cloud-s1', 'release/2.0');
    // The card's target was removed: the Hub names no base, so the old one is dropped.
    await ask({ op: 'changes' });
    expect(setSessionBaseBranch).toHaveBeenLastCalledWith('cloud-s1', null);
  });

  it('answers 404 for a session that never ran here', async () => {
    const { ask } = host(false);
    const reply = await ask({ op: 'read', path: 'a.txt' });
    expect(reply).toMatchObject({ status: 404, body: { error: 'no_worktree' } });
  });
});

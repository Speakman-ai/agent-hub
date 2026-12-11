import type { MachineReviewEngine } from '../shared/utils/engineStartFailure.js';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DESKTOP_RUNNER_CLOSE,
  DESKTOP_RUNNER_IPC_HUB_CLOSED,
  DESKTOP_RUNNER_IPC_PUSH,
  DESKTOP_RUNNER_SUBPROTOCOL,
  DESKTOP_RUNNER_TURNED_OFF_REASON,
  encodeFrame,
  parseRunnerToHubFrame,
  type HubToRunnerFrame,
  type RunnerToHubFrame,
} from '../shared/utils/desktopRunnerProtocol.js';
import {
  DESKTOP_RUNNER_IPC_IN,
  DESKTOP_RUNNER_IPC_OUT,
  createDesktopRunner,
  createDesktopRunnerSettings,
  linkedFolders,
  runnerSocketUrl,
  sendToServerProcess,
  withRunnerOps,
  type DesktopRunnerDeps,
  type DesktopRunnerSettings,
  type RunnerSocket,
} from './desktop-runner.js';
import { localSessionsTransportRefusal } from './hub-transport.js';
import type { RemoteHubService } from './remote-hub-service.js';

const KEY = `ahub_${'k'.repeat(43)}`;
const HUB = { id: 'hub-1', url: 'https://hub.example.com', status: 'ok' };

class FakeSocket implements RunnerSocket {
  readyState = 0;
  sent: RunnerToHubFrame[] = [];
  closedWith: number | null = null;
  closedReason: string | null = null;
  #handlers: Record<string, Array<(ev: unknown) => void>> = {};
  constructor(
    readonly url: string,
    readonly protocols: string[],
  ) {}
  addEventListener(type: string, fn: (ev: never) => void) {
    (this.#handlers[type] ??= []).push(fn as (ev: unknown) => void);
  }
  #emit(type: string, ev?: unknown) {
    for (const fn of this.#handlers[type] ?? []) fn(ev);
  }
  send(data: string) {
    const parsed = parseRunnerToHubFrame(data);
    if (!parsed.ok) throw new Error(parsed.error);
    this.sent.push(parsed.frame);
  }
  close(code = 1000, reason = '') {
    this.closedWith = code;
    this.closedReason = reason;
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.#emit('open');
  }
  receive(frame: HubToRunnerFrame) {
    this.#emit('message', { data: encodeFrame(frame) });
  }
  /** A failed handshake: Node's WebSocket emits error and no close. */
  fail() {
    this.#emit('error', {});
  }
  drop(code = 1006, reason = '') {
    this.readyState = 3;
    this.#emit('close', { code, reason });
  }
}

function memorySettings(allowed: string[] = []): DesktopRunnerSettings {
  const off = new Set<string>();
  const allow = new Set(allowed);
  const automationOff = new Set<string>();
  const unsent = new Set<string>();
  const noticed = new Set<string>();
  const caps = new Map<string, number>();
  const reviewerEngines = new Map<string, MachineReviewEngine>();
  return {
    machineId: () => 'machine-1',
    reviewerEngine: (url) => reviewerEngines.get(url) ?? null,
    setReviewerEngine: (url, engine) => {
      if (engine === null) reviewerEngines.delete(url);
      else reviewerEngines.set(url, engine as MachineReviewEngine);
    },
    workerSessionCap: (url) => caps.get(url) ?? null,
    setWorkerSessionCap: (url, cap) => {
      if (cap === null) caps.delete(url);
      else caps.set(url, cap);
    },
    // On by default, as the real settings are; a public plain-HTTP Hub is never on.
    isAllowed: (url) => !off.has(url) && !localSessionsTransportRefusal(url),
    setAllowed: (url, on) => {
      if (on) off.delete(url);
      else off.add(url);
    },
    migrateAllow: () => {},
    automatedTurnsAllowed: (url) => !automationOff.has(url),
    setAutomatedTurnsAllowed: (url, on) => {
      if (on) automationOff.delete(url);
      else automationOff.add(url);
    },
    automatedTurnsOffUnsent: (url) => unsent.has(url),
    setAutomatedTurnsOffUnsent: (url, on) => {
      if (on) unsent.add(url);
      else unsent.delete(url);
    },
    claimFirstAutomatedTurnNotice: (url) => {
      if (noticed.has(url)) return false;
      noticed.add(url);
      return true;
    },
  };
}

function setup(overrides: Partial<DesktopRunnerDeps> = {}) {
  const sockets: FakeSocket[] = [];
  const timers: Array<{ fn: () => void; ms: number }> = [];
  const forwarded: unknown[] = [];
  const deps: DesktopRunnerDeps = {
    settings: memorySettings([HUB.url]),
    hubs: () => [HUB],
    getKey: () => KEY,
    listFolders: async () => [{ remoteProjectId: 'proj', folderName: 'proj' }],
    forwardToServer: (msg) => {
      forwarded.push(msg);
      return true;
    },
    checkKey: async () => 'ok',
    createSocket: (url, protocols) => {
      const s = new FakeSocket(url, protocols);
      sockets.push(s);
      return s;
    },
    machineName: () => 'Ana Mac',
    appVersion: () => '9.9.9',
    setTimer: (fn, ms) => {
      timers.push({ fn, ms });
      return timers.length;
    },
    clearTimer: () => {},
    backoffBaseMs: 100,
    backoffMaxMs: 400,
    logger: { info: () => {}, warn: () => {} },
    ...overrides,
  };
  return { runner: createDesktopRunner(deps), deps, sockets, timers, forwarded };
}

async function connected(t: ReturnType<typeof setup>, index = 0): Promise<FakeSocket> {
  await vi.waitFor(() => expect(t.sockets.length).toBeGreaterThan(index));
  const socket = t.sockets[index]!;
  socket.open();
  socket.receive({ type: 'welcome', protocolVersion: 1, userId: 'u1' });
  return socket;
}

describe('desktop runner (Electron main)', () => {
  it('connects to a signed-in Hub by default and stops when the user turns local sessions off', async () => {
    const t = setup({ settings: memorySettings([]) });
    t.runner.sync();
    await connected(t);
    await vi.waitFor(() =>
      expect(t.runner.status(HUB.url)).toMatchObject({ allowed: true, state: 'connected' }),
    );
    t.runner.setAllowed(HUB.url, false);
    await new Promise((r) => setTimeout(r, 5));
    expect(t.runner.status(HUB.url)).toEqual({
      allowed: false,
      automatedTurns: true,
      workerSessionCap: null,
      hubWorkerSessionCap: null,
      reviewerEngine: null,
      state: 'off',
      message: null,
    });

    t.runner.setAllowed(HUB.url, true);
    // The first socket was closed when the switch went off; this is the new one.
    const socket = await connected(t, 1);
    await vi.waitFor(() =>
      expect(t.runner.status(HUB.url)).toMatchObject({ allowed: true, state: 'connected' }),
    );

    t.runner.setAllowed(HUB.url, false);
    expect(socket.closedWith).toBe(1000);
    // The Hub reads this reason to refuse messages instead of queueing them.
    expect(socket.closedReason).toBe(DESKTOP_RUNNER_TURNED_OFF_REASON);
    expect(t.runner.status(HUB.url).state).toBe('off');
  });

  it('fails the turns the local server was running to the Hub when the server dies', async () => {
    const t = setup();
    t.runner.sync();
    const socket = await connected(t);
    const turn = (turnId: string) => ({
      type: 'turn' as const,
      turnId,
      sessionId: 's1',
      remoteProjectId: 'proj',
      agentId: 'dev',
      engine: 'claude-code',
      model: null,
      message: 'hi',
      systemPrompt: 'sys',
    });
    socket.receive(turn('t1'));
    socket.receive(turn('t2'));
    // t1 finished normally before the server died.
    t.runner.handleServerMessage({
      type: DESKTOP_RUNNER_IPC_OUT,
      hubUrl: HUB.url,
      frame: { type: 'turn-done', turnId: 't1', sessionId: 's1' },
    });
    t.runner.localServerGone('exited with code 1');
    const errors = socket.sent.filter((f) => f.type === 'turn-error');
    expect(errors).toEqual([
      expect.objectContaining({
        turnId: 't2',
        sessionId: 's1',
        code: 'local_server_unavailable',
        message: expect.stringMatching(/exited with code 1 during this turn/),
      }),
    ]);
    for (const frame of socket.sent) expect(parseRunnerToHubFrame(frame).ok).toBe(true);
    // Nothing is left to fail a second time.
    t.runner.localServerGone('exited with code 1');
    expect(socket.sent.filter((f) => f.type === 'turn-error')).toHaveLength(1);
  });

  it('refuses to allow local sessions for a public Hub over plain HTTP', () => {
    const insecure = { ...HUB, url: 'http://hub.example.com' };
    const t = setup({ settings: memorySettings([]), hubs: () => [insecure] });
    expect(() => t.runner.setAllowed(insecure.url, true)).toThrow(/HTTPS/);
    expect(t.runner.status(insecure.url).allowed).toBe(false);
    // Turning it off still works.
    t.runner.setAllowed(insecure.url, false);
  });

  it('never connects to, or sends the key to, a public plain HTTP Hub', async () => {
    const insecure = { ...HUB, url: 'http://hub.example.com' };
    const getKey = vi.fn(() => KEY);
    const t = setup({ settings: memorySettings([insecure.url]), hubs: () => [insecure], getKey });
    t.runner.sync();
    await new Promise((r) => setTimeout(r, 5));
    expect(t.sockets).toHaveLength(0);
    expect(getKey).not.toHaveBeenCalled();
    // Local sessions are off for it, whatever the settings file says.
    expect(t.runner.status(insecure.url)).toMatchObject({ allowed: false, state: 'off' });
  });

  it('connects to a private-network Hub over plain HTTP', async () => {
    const lan = { ...HUB, url: 'http://192.168.1.20:3051' };
    const t = setup({ settings: memorySettings([lan.url]), hubs: () => [lan] });
    t.runner.sync();
    const socket = await connected(t);
    expect(socket.url).toBe('ws://192.168.1.20:3051/api/desktop-runner/ws');
  });

  it('closes without the turned-off reason when the Hub signs out', async () => {
    let hubs = [HUB];
    const t = setup({ hubs: () => hubs });
    t.runner.sync();
    const socket = await connected(t);
    hubs = [{ ...HUB, status: 'signed_out' }];
    t.runner.sync();
    expect(socket.closedReason).toBe('Disconnected');
  });

  describe('turns sent from another device', () => {
    const typedTurn = {
      type: 'turn' as const,
      turnId: 't-1',
      sessionId: 's1',
      remoteProjectId: 'proj',
      agentId: 'a',
      engine: 'claude-code',
      model: null,
      message: 'hi',
      systemPrompt: 'sys',
    };

    it('shows one notice for a message typed elsewhere, none for this machine or automation', async () => {
      const onTurnFromOtherDevice = vi.fn();
      const t = setup({ onTurnFromOtherDevice });
      t.runner.sync();
      const socket = await connected(t);
      socket.receive({ ...typedTurn, sentFrom: { machineId: null, sessionName: 'Fix build' } });
      expect(onTurnFromOtherDevice).toHaveBeenCalledTimes(1);
      expect(onTurnFromOtherDevice).toHaveBeenCalledWith({
        hubUrl: HUB.url,
        sessionId: 's1',
        sessionName: 'Fix build',
      });
      socket.receive({ ...typedTurn, turnId: 't-2', sentFrom: { machineId: 'machine-2' } });
      expect(onTurnFromOtherDevice).toHaveBeenCalledTimes(2);

      socket.receive({ ...typedTurn, turnId: 't-3', sentFrom: { machineId: 'machine-1' } });
      socket.receive({ ...typedTurn, turnId: 't-4' });
      socket.receive({
        ...typedTurn,
        turnId: 't-5',
        automation: { source: 'poller', actingForUserId: 'u1' },
      });
      expect(onTurnFromOtherDevice).toHaveBeenCalledTimes(2);
    });
  });

  it('skips signed-out Hubs', async () => {
    const t = setup({ hubs: () => [{ ...HUB, status: 'signed_out' }] });
    t.runner.sync();
    await new Promise((r) => setTimeout(r, 5));
    expect(t.sockets).toHaveLength(0);
  });

  it('authenticates with the key in the subprotocol list and says hello with linked folders', async () => {
    const t = setup();
    t.runner.sync();
    const socket = await connected(t);
    expect(socket.url).toBe('wss://hub.example.com/api/desktop-runner/ws');
    expect(socket.protocols).toEqual([DESKTOP_RUNNER_SUBPROTOCOL, `agenthub.key.${KEY}`]);
    expect(socket.url).not.toContain(KEY);
    expect(socket.sent[0]).toEqual({
      type: 'hello',
      protocolVersion: 1,
      machineId: 'machine-1',
      machineName: 'Ana Mac',
      appVersion: '9.9.9',
      folders: [{ remoteProjectId: 'proj', folderName: 'proj' }],
      capabilities: [
        'preview',
        'preview-verify',
        'session-worktree',
        'session-cleanup',
        'turn-access',
        'skill-paths',
        'review-turn',
        'review-working-tree',
        'review-branches',
        'turn-mode',
        'code-files',
        'session-rules',
        'turn-attachments',
      ],
      automatedTurns: true,
    });
  });

  describe('automated turns switch', () => {
    const automatedTurn = {
      type: 'turn' as const,
      turnId: 't-auto',
      sessionId: 's1',
      remoteProjectId: 'proj',
      agentId: 'a',
      engine: 'claude-code',
      model: null,
      message: 'poll',
      systemPrompt: 'sys',
      automation: { source: 'poller' as const, actingForUserId: 'u1', ref: 'p1' },
    };

    it('refuses an automated turn when the switch is off, whatever the Hub thinks', async () => {
      const settings = memorySettings([HUB.url]);
      settings.setAutomatedTurnsAllowed(HUB.url, false);
      const t = setup({ settings });
      t.runner.sync();
      const socket = await connected(t);
      expect(socket.sent[0]).toMatchObject({ type: 'hello', automatedTurns: false });
      const before = t.forwarded.length;
      socket.receive(automatedTurn);
      expect(t.forwarded.length).toBe(before);
      expect(socket.sent.at(-1)).toEqual({
        type: 'turn-error',
        turnId: 't-auto',
        sessionId: 's1',
        code: 'automation_disabled',
        message: 'Automated turns are turned off in the desktop app on Ana Mac.',
      });
      // A typed turn still runs.
      socket.receive({ ...automatedTurn, turnId: 't-typed', automation: null });
      expect(t.forwarded.length).toBe(before + 1);
    });

    it('stores the switch and tells the connected Hub', async () => {
      const t = setup();
      t.runner.sync();
      const socket = await connected(t);
      t.runner.setAutomatedTurnsAllowed(HUB.url, false);
      expect(t.deps.settings.automatedTurnsAllowed(HUB.url)).toBe(false);
      expect(socket.sent.at(-1)).toEqual({ type: 'runner-settings', automatedTurns: false });
      socket.receive(automatedTurn);
      expect(socket.sent.at(-1)).toMatchObject({ code: 'automation_disabled' });
    });

    it('lists running automated turns, not typed ones, until they end', async () => {
      const onAutomatedTurnsChange = vi.fn();
      let now = 1_000;
      const t = setup({ onAutomatedTurnsChange, now: () => now });
      t.runner.sync();
      const socket = await connected(t);
      socket.receive({ ...automatedTurn, sessionName: 'Fix login' });
      socket.receive({ ...automatedTurn, turnId: 't-typed', sessionId: 's2', automation: null });
      now = 2_000;
      socket.receive({
        ...automatedTurn,
        turnId: 't-epic',
        sessionId: 's3',
        automation: { source: 'epic-manager', actingForUserId: 'u1', ref: 'e1' },
      });
      expect(t.runner.automatedTurns()).toEqual([
        expect.objectContaining({
          turnId: 't-auto',
          sessionId: 's1',
          sessionName: 'Fix login',
          source: 'poller',
          hubUrl: HUB.url,
          startedAt: 1_000,
          stopping: false,
        }),
        expect.objectContaining({ turnId: 't-epic', source: 'epic-manager', sessionName: null }),
      ]);
      expect(onAutomatedTurnsChange).toHaveBeenCalled();

      t.runner.handleServerMessage({
        type: DESKTOP_RUNNER_IPC_OUT,
        hubUrl: HUB.url,
        frame: { type: 'turn-done', turnId: 't-auto', sessionId: 's1' },
      });
      t.runner.handleServerMessage({
        type: DESKTOP_RUNNER_IPC_OUT,
        hubUrl: HUB.url,
        frame: {
          type: 'turn-error',
          turnId: 't-typed',
          sessionId: 's2',
          code: 'failed',
          message: 'x',
        },
      });
      expect(t.runner.automatedTurns().map((x) => x.turnId)).toEqual(['t-epic']);
      expect(t.runner.automatedTurnForSession('s3')).toMatchObject({ turnId: 't-epic' });

      // The Hub connection dropping cancels its turns here.
      socket.drop(1006);
      expect(t.runner.automatedTurns()).toEqual([]);
    });

    it('does not list a turn the local server never got', async () => {
      const t = setup({ forwardToServer: () => false });
      t.runner.sync();
      const socket = await connected(t);
      socket.receive(automatedTurn);
      expect(t.runner.automatedTurns()).toEqual([]);
      expect(socket.sent.at(-1)).toMatchObject({ code: 'local_server_unavailable' });
    });

    it('Stop sends the standard cancel and tells the Hub it was stopped on the machine', async () => {
      const t = setup();
      t.runner.sync();
      const socket = await connected(t);
      socket.receive(automatedTurn);
      expect(t.runner.stopAutomatedTurn(HUB.url, 't-auto')).toBe(true);
      expect(t.forwarded.at(-1)).toEqual({
        type: DESKTOP_RUNNER_IPC_IN,
        hubUrl: HUB.url,
        hubId: HUB.id,
        frame: { type: 'cancel', turnId: 't-auto' },
      });
      expect(t.runner.automatedTurns()[0]).toMatchObject({ stopping: true });
      t.runner.handleServerMessage({
        type: DESKTOP_RUNNER_IPC_OUT,
        hubUrl: HUB.url,
        frame: { type: 'turn-done', turnId: 't-auto', sessionId: 's1', cancelled: true },
      });
      expect(socket.sent.at(-1)).toEqual({
        type: 'turn-done',
        turnId: 't-auto',
        sessionId: 's1',
        cancelled: true,
        stoppedOnMachine: true,
      });
      expect(t.runner.automatedTurns()).toEqual([]);
      // Unknown or finished turns are not stopped.
      expect(t.runner.stopAutomatedTurn(HUB.url, 't-auto')).toBe(false);
    });

    it('keeps Stop available when the cancel never reached the local server', async () => {
      let serverUp = true;
      const t = setup({ forwardToServer: () => serverUp });
      t.runner.sync();
      const socket = await connected(t);
      socket.receive(automatedTurn);
      serverUp = false;
      expect(t.runner.stopAutomatedTurn(HUB.url, 't-auto')).toBe(false);
      expect(t.runner.automatedTurns()[0]).toMatchObject({ turnId: 't-auto', stopping: false });
      serverUp = true;
      expect(t.runner.stopAutomatedTurn(HUB.url, 't-auto')).toBe(true);
      expect(t.runner.automatedTurns()[0]).toMatchObject({ stopping: true });
    });

    it('offers Stop again when the cancel fails after IPC took it', async () => {
      const failures: Array<(err: Error) => void> = [];
      const t = setup({
        forwardToServer: (_msg, onFailed) => {
          if (onFailed) failures.push(onFailed);
          return true;
        },
      });
      t.runner.sync();
      const socket = await connected(t);
      socket.receive(automatedTurn);
      failures.length = 0;
      expect(t.runner.stopAutomatedTurn(HUB.url, 't-auto')).toBe(true);
      expect(t.runner.automatedTurns()[0]).toMatchObject({ stopping: true });
      expect(failures).toHaveLength(1);
      failures[0](new Error('server exited'));
      expect(t.runner.automatedTurns()[0]).toMatchObject({ turnId: 't-auto', stopping: false });
      expect(t.runner.stopAutomatedTurn(HUB.url, 't-auto')).toBe(true);
      expect(t.runner.automatedTurns()[0]).toMatchObject({ stopping: true });
    });

    it('keeps a running turn when the switch goes off, and refuses the next one', async () => {
      const t = setup();
      t.runner.sync();
      const socket = await connected(t);
      socket.receive(automatedTurn);
      t.runner.setAutomatedTurnsAllowed(HUB.url, false);
      expect(t.runner.automatedTurns()).toHaveLength(1);
      expect(t.runner.status(HUB.url).automatedTurns).toBe(false);
      socket.receive({ ...automatedTurn, turnId: 't-next' });
      expect(socket.sent.at(-1)).toMatchObject({ turnId: 't-next', code: 'automation_disabled' });
      expect(t.runner.automatedTurns().map((x) => x.turnId)).toEqual(['t-auto']);
    });

    it('reports an off switch made while offline in the next hello, then the real value', async () => {
      const settings = memorySettings([]);
      const t = setup({ settings });
      t.runner.setAutomatedTurnsAllowed(HUB.url, false);
      t.runner.setAutomatedTurnsAllowed(HUB.url, true);
      expect(settings.automatedTurnsOffUnsent(HUB.url)).toBe(true);
      t.runner.setAllowed(HUB.url, true);
      const socket = await connected(t);
      // Off in the hello, so the Hub refuses what it held while the switch was off.
      expect(socket.sent[0]).toMatchObject({ type: 'hello', automatedTurns: false });
      expect(socket.sent.at(-1)).toEqual({ type: 'runner-settings', automatedTurns: true });
      expect(settings.automatedTurnsOffUnsent(HUB.url)).toBe(false);
      // Later connections say hello with the stored value.
      socket.drop(1006);
      t.timers.at(-1)!.fn();
      const again = await connected(t, 1);
      expect(again.sent[0]).toMatchObject({ type: 'hello', automatedTurns: true });
    });

    it('restarts the handshake when the switch turns on between hello and welcome', async () => {
      const settings = memorySettings([HUB.url]);
      settings.setAutomatedTurnsAllowed(HUB.url, false);
      const t = setup({ settings });
      t.runner.sync();
      await vi.waitFor(() => expect(t.sockets.length).toBe(1));
      const first = t.sockets[0]!;
      first.open();
      expect(first.sent[0]).toMatchObject({ type: 'hello', automatedTurns: false });
      t.runner.setAutomatedTurnsAllowed(HUB.url, true);
      expect(first.closedWith).toBe(1000);
      const second = await connected(t, 1);
      expect(second.sent[0]).toMatchObject({ type: 'hello', automatedTurns: true });
      expect(second.sent.map((f) => f.type)).toEqual(['hello']);
    });

    it('delivers an off made between hello and welcome even when it is turned back on', async () => {
      const t = setup();
      t.runner.sync();
      await vi.waitFor(() => expect(t.sockets.length).toBe(1));
      const first = t.sockets[0]!;
      first.open();
      expect(first.sent[0]).toMatchObject({ type: 'hello', automatedTurns: true });
      t.runner.setAutomatedTurnsAllowed(HUB.url, false);
      t.runner.setAutomatedTurnsAllowed(HUB.url, true);
      expect(first.closedWith).toBe(1000);
      // The off reaches the Hub in the hello, before anything it held can run.
      const last = await connected(t, 1);
      expect(last.sent[0]).toMatchObject({ type: 'hello', automatedTurns: false });
      expect(last.sent.at(-1)).toEqual({ type: 'runner-settings', automatedTurns: true });
      expect(t.deps.settings.automatedTurnsOffUnsent(HUB.url)).toBe(false);
      expect(t.sockets).toHaveLength(2);
    });

    it('does not restart a connection that is retrying (no hello on the wire)', async () => {
      const t = setup();
      t.runner.sync();
      const socket = await connected(t);
      socket.drop(1006);
      const before = t.sockets.length;
      t.runner.setAutomatedTurnsAllowed(HUB.url, false);
      expect(t.sockets.length).toBe(before);
      expect(t.deps.settings.automatedTurnsOffUnsent(HUB.url)).toBe(true);
    });

    it('sends the epic worker cap in the hello only when set, and in runner-settings when changed', async () => {
      const settings = memorySettings([HUB.url]);
      const t = setup({ settings });
      t.runner.sync();
      const socket = await connected(t);
      expect(socket.sent[0]).not.toHaveProperty('workerSessionCap');

      t.runner.setWorkerSessionCap(HUB.url, 3);
      // Pushed on the open connection: no reconnect, so running turns are untouched.
      expect(t.sockets).toHaveLength(1);
      expect(socket.sent.at(-1)).toEqual({
        type: 'runner-settings',
        automatedTurns: true,
        workerSessionCap: 3,
      });
      expect(t.runner.status(HUB.url).workerSessionCap).toBe(3);

      // Every settings frame carries the cap, so the Hub never drops it.
      t.runner.setAutomatedTurnsAllowed(HUB.url, false);
      expect(socket.sent.at(-1)).toEqual({
        type: 'runner-settings',
        automatedTurns: false,
        workerSessionCap: 3,
      });
      t.runner.setAutomatedTurnsAllowed(HUB.url, true);

      // Cleared: the frame omits it, which puts the Hub back on its default.
      t.runner.setWorkerSessionCap(HUB.url, null);
      expect(socket.sent.at(-1)).toEqual({ type: 'runner-settings', automatedTurns: true });

      t.runner.setWorkerSessionCap(HUB.url, 5);
      socket.drop(1006);
      t.timers.at(-1)!.fn();
      const again = await connected(t, 1);
      expect(again.sent[0]).toMatchObject({ type: 'hello', workerSessionCap: 5 });
      expect(again.sent.map((f) => f.type)).toEqual(['hello']);
    });

    it('saves the engine of a review the owner asked to remember, and tells the Hub', async () => {
      const t = setup();
      t.runner.sync();
      const socket = await connected(t);
      expect(socket.sent[0]).not.toHaveProperty('reviewerEngine');
      socket.receive({
        type: 'turn',
        turnId: 't1',
        sessionId: 's1',
        remoteProjectId: 'proj',
        agentId: 'rev',
        engine: 'claude-code',
        model: null,
        message: 'review',
        systemPrompt: 'sys',
        review: { userPrompt: 'u', reviewCorpus: null, tailReminder: 't', rememberEngine: true },
      });
      expect(t.deps.settings.reviewerEngine(HUB.url)).toBe('claude-code');
      expect(t.runner.status(HUB.url).reviewerEngine).toBe('claude-code');
      expect(socket.sent.at(-1)).toEqual({
        type: 'runner-settings',
        automatedTurns: true,
        reviewerEngine: 'claude-code',
      });
      for (const frame of socket.sent) expect(parseRunnerToHubFrame(frame).ok).toBe(true);
      // The turn still runs.
      expect(t.forwarded.at(-1)).toMatchObject({ frame: { type: 'turn', turnId: 't1' } });

      // Changed in settings: pushed on the open connection, and sent in the next hello.
      t.runner.setReviewerEngine(HUB.url, null);
      expect(socket.sent.at(-1)).toEqual({ type: 'runner-settings', automatedTurns: true });
      t.runner.setReviewerEngine(HUB.url, 'codex-cli');
      socket.drop(1006);
      t.timers.at(-1)!.fn();
      const again = await connected(t, 1);
      expect(again.sent[0]).toMatchObject({ type: 'hello', reviewerEngine: 'codex-cli' });
    });

    it("remembers the Hub's default worker cap from welcome across a reconnect", async () => {
      const t = setup();
      t.runner.sync();
      await vi.waitFor(() => expect(t.sockets.length).toBe(1));
      const socket = t.sockets[0]!;
      socket.open();
      expect(t.runner.status(HUB.url).hubWorkerSessionCap).toBeNull();
      socket.receive({
        type: 'welcome',
        protocolVersion: 1,
        userId: 'u1',
        defaultWorkerSessionCap: 3,
      });
      expect(t.runner.status(HUB.url).hubWorkerSessionCap).toBe(3);
      // Kept while the connection is down, so the field keeps its number.
      socket.drop(1006);
      expect(t.runner.status(HUB.url).hubWorkerSessionCap).toBe(3);
      // A Hub that no longer sends it goes back to unknown.
      t.timers.at(-1)!.fn();
      const again = await connected(t, 1);
      expect(again).toBeDefined();
      expect(t.runner.status(HUB.url).hubWorkerSessionCap).toBeNull();
    });

    it('sends a cap changed between hello and welcome once the Hub welcomes', async () => {
      const t = setup();
      t.runner.sync();
      await vi.waitFor(() => expect(t.sockets.length).toBe(1));
      const socket = t.sockets[0]!;
      socket.open();
      t.runner.setWorkerSessionCap(HUB.url, 4);
      expect(socket.sent.map((f) => f.type)).toEqual(['hello']);
      socket.receive({ type: 'welcome', protocolVersion: 1, userId: 'u1' });
      expect(socket.sent.at(-1)).toEqual({
        type: 'runner-settings',
        automatedTurns: true,
        workerSessionCap: 4,
      });
      // The Hub accepts what the app sends.
      for (const frame of socket.sent) expect(parseRunnerToHubFrame(frame).ok).toBe(true);
    });

    it('sends nothing extra on welcome when the hello was current', async () => {
      const t = setup();
      t.runner.sync();
      const socket = await connected(t);
      expect(socket.sent.map((f) => f.type)).toEqual(['hello']);
    });

    it('asks for the first-turn notice once per Hub', async () => {
      const onFirstAutomatedTurn = vi.fn();
      const t = setup({ onFirstAutomatedTurn });
      t.runner.sync();
      const socket = await connected(t);
      socket.receive(automatedTurn);
      socket.receive({ ...automatedTurn, turnId: 't-2' });
      socket.receive({ ...automatedTurn, turnId: 't-typed', automation: null });
      expect(onFirstAutomatedTurn).toHaveBeenCalledTimes(1);
      expect(onFirstAutomatedTurn).toHaveBeenCalledWith(HUB.url);
    });
  });

  it('announces the screencast only when main can serve it', async () => {
    const t = setup({ screencast: { handleHubFrame: () => {}, hubClosed: () => {} } });
    t.runner.sync();
    const socket = await connected(t);
    expect(socket.sent[0]).toMatchObject({
      capabilities: [
        'preview',
        'preview-screencast',
        'preview-verify',
        'session-worktree',
        'session-cleanup',
        'turn-access',
        'skill-paths',
        'review-turn',
        'review-working-tree',
        'review-branches',
        'turn-mode',
        'code-files',
        'session-rules',
        'turn-attachments',
      ],
    });
  });

  it('serves screencast frames in main, never forwarding them to the local server', async () => {
    const handled: Array<{ hubUrl: string; type: string }> = [];
    const closed: string[] = [];
    const t = setup({
      screencast: {
        handleHubFrame: (hubUrl, frame, send) => {
          handled.push({ hubUrl, type: frame.type });
          if (frame.type === 'screencast-input') {
            send({
              type: 'screencast-input-result',
              sessionId: frame.sessionId,
              inputId: frame.inputId,
              ok: true,
            });
          }
        },
        hubClosed: (hubUrl) => closed.push(hubUrl),
      },
    });
    t.runner.sync();
    const socket = await connected(t);
    const start = {
      type: 'screencast-start' as const,
      sessionId: 's1',
      remoteProjectId: 'proj',
      maxWidth: 1280,
      maxHeight: 800,
      quality: 60,
    };
    socket.receive({ ...start, remoteProjectId: 'elsewhere' });
    expect(socket.sent.at(-1)).toMatchObject({ type: 'screencast-state', status: 'closed' });
    expect(handled).toHaveLength(0);

    socket.receive(start);
    socket.receive({
      type: 'screencast-input',
      sessionId: 's1',
      inputId: 'i1',
      input: { kind: 'mouse', type: 'click', x: 1, y: 2 },
    });
    expect(handled.map((h) => h.type)).toEqual(['screencast-start', 'screencast-input']);
    expect(handled[0]!.hubUrl).toBe(HUB.url);
    expect(socket.sent.at(-1)).toMatchObject({
      type: 'screencast-input-result',
      inputId: 'i1',
      ok: true,
    });
    expect(t.forwarded).toHaveLength(0);

    socket.drop();
    expect(closed).toEqual([HUB.url]);
  });

  it('refuses screencast input when main has no screencaster', async () => {
    const t = setup();
    t.runner.sync();
    const socket = await connected(t);
    socket.receive({
      type: 'screencast-navigate',
      sessionId: 's1',
      inputId: 'i1',
      url: 'http://localhost:3000/',
    });
    expect(socket.sent.at(-1)).toMatchObject({
      type: 'screencast-input-result',
      ok: false,
      code: 'no_browser',
    });
    expect(t.forwarded).toHaveLength(0);
  });

  it('reconnects with exponential backoff, capped, and resets after a welcome', async () => {
    const t = setup();
    t.runner.sync();
    // Failed handshakes re-check the key first, so the retry timer is async.
    const dropAndRetry = async (i: number) => {
      t.sockets[i]!.drop();
      await vi.waitFor(() => expect(t.timers).toHaveLength(1));
      t.timers.shift()!.fn();
      await vi.waitFor(() => expect(t.sockets).toHaveLength(i + 2));
    };
    await vi.waitFor(() => expect(t.sockets).toHaveLength(1));
    await dropAndRetry(0);
    await dropAndRetry(1);
    await dropAndRetry(2);
    t.sockets[3]!.drop();
    await vi.waitFor(() => expect(t.timers).toHaveLength(1));
    expect(t.runner.status(HUB.url).state).toBe('retrying');
    const delays = [100, 200, 400, 400];
    expect(t.timers.map((x) => x.ms)).toEqual(delays.slice(3));
    t.timers.shift()!.fn();
    await connected(t, 4);
    t.sockets[4]!.drop();
    expect(t.timers.at(-1)!.ms).toBe(100);
  });

  it('tells the local server when a Hub connection drops or is turned off', async () => {
    const t = setup();
    t.runner.sync();
    const first = await connected(t);
    first.drop();
    expect(t.forwarded).toEqual([{ type: DESKTOP_RUNNER_IPC_HUB_CLOSED, hubUrl: HUB.url }]);

    t.timers.shift()!.fn();
    await connected(t, 1);
    t.runner.setAllowed(HUB.url, false);
    expect(t.forwarded).toEqual([
      { type: DESKTOP_RUNNER_IPC_HUB_CLOSED, hubUrl: HUB.url },
      { type: DESKTOP_RUNNER_IPC_HUB_CLOSED, hubUrl: HUB.url },
    ]);
  });

  it('drops a message that arrives on a connection after it was turned off', async () => {
    const t = setup();
    t.runner.sync();
    const socket = await connected(t);
    t.runner.setAllowed(HUB.url, false);
    const before = t.forwarded.length;
    socket.receive({
      type: 'turn',
      turnId: 'late',
      sessionId: 's1',
      remoteProjectId: 'proj',
      agentId: 'a',
      engine: 'claude-code',
      model: null,
      message: 'go',
      systemPrompt: 'sys',
    });
    socket.receive({
      type: 'pty-open',
      sessionId: 's1',
      remoteProjectId: 'proj',
      cols: 80,
      rows: 24,
    });
    expect(t.forwarded.slice(before)).toEqual([]);
  });

  it('reports a turn whose IPC delivery fails later, and only then', async () => {
    let fail!: (err: Error) => void;
    const t = setup({
      forwardToServer: (_msg, onFailed) => {
        fail = onFailed!;
        return true;
      },
    });
    t.runner.sync();
    const socket = await connected(t);
    socket.receive({
      type: 'turn',
      turnId: 't1',
      sessionId: 's1',
      remoteProjectId: 'proj',
      agentId: 'a',
      engine: 'claude-code',
      model: null,
      message: 'go',
      systemPrompt: 'sys',
    });
    expect(socket.sent.some((f) => f.type === 'turn-error')).toBe(false);
    fail(new Error('channel closed'));
    expect(socket.sent.at(-1)).toMatchObject({
      type: 'turn-error',
      code: 'local_server_unavailable',
    });
  });

  it('stops retrying when a failed handshake is explained by a rejected key', async () => {
    const checkKey = vi.fn(async () => 'rejected' as const);
    const t = setup({ checkKey });
    t.runner.sync();
    await vi.waitFor(() => expect(t.sockets).toHaveLength(1));
    t.sockets[0]!.drop(1006);
    await vi.waitFor(() =>
      expect(t.runner.status(HUB.url)).toMatchObject({
        state: 'stopped',
        message: 'The Hub rejected the saved key. Sign in again.',
      }),
    );
    expect(checkKey).toHaveBeenCalledWith(HUB);
    expect(t.timers).toHaveLength(0);
  });

  it('ends a socket once whether the handshake fails with error alone or error then close', async () => {
    const t = setup();
    t.runner.sync();
    await vi.waitFor(() => expect(t.sockets).toHaveLength(1));
    t.sockets[0]!.fail();
    await vi.waitFor(() => expect(t.timers).toHaveLength(1));
    t.sockets[0]!.drop(1006);
    await new Promise((r) => setTimeout(r, 5));
    expect(t.timers).toHaveLength(1);
    expect(t.forwarded).toEqual([{ type: DESKTOP_RUNNER_IPC_HUB_CLOSED, hubUrl: HUB.url }]);
  });

  it('reconnects as soon as the user signs in again after a rejected key', async () => {
    let hubStatus = 'ok';
    let verdict: 'ok' | 'rejected' = 'rejected';
    const t = setup({
      hubs: () => [{ ...HUB, status: hubStatus }],
      checkKey: async () => {
        if (verdict === 'rejected') hubStatus = 'signed_out';
        return verdict;
      },
    });
    t.runner.sync();
    await vi.waitFor(() => expect(t.sockets).toHaveLength(1));
    t.sockets[0]!.drop(1006);
    await vi.waitFor(() => expect(t.runner.status(HUB.url).state).toBe('stopped'));

    // Signing in again stores a working key; the Remote Hubs add/verify
    // wrapper then calls sync, before any periodic sync runs.
    hubStatus = 'ok';
    verdict = 'ok';
    t.runner.sync({ retryStopped: true });
    const socket = await connected(t, 1);
    expect(socket).toBe(t.sockets[1]);
    expect(t.runner.status(HUB.url)).toMatchObject({ state: 'connected', message: null });
  });

  it('keeps a protocol-incompatible Hub stopped across routine syncs', async () => {
    const t = setup();
    t.runner.sync();
    const socket = await connected(t);
    socket.drop(DESKTOP_RUNNER_CLOSE.protocolError, 'Protocol 1 is not supported');
    expect(t.runner.status(HUB.url)).toEqual({
      allowed: true,
      automatedTurns: true,
      workerSessionCap: null,
      hubWorkerSessionCap: null,
      reviewerEngine: null,
      state: 'stopped',
      message: 'Protocol 1 is not supported',
    });
    for (let i = 0; i < 3; i++) t.runner.sync();
    await new Promise((r) => setTimeout(r, 5));
    expect(t.sockets).toHaveLength(1);
    expect(t.timers).toHaveLength(0);
    expect(t.runner.status(HUB.url).state).toBe('stopped');

    // Turning local sessions off and on is an explicit retry.
    t.runner.setAllowed(HUB.url, false);
    t.runner.setAllowed(HUB.url, true);
    await vi.waitFor(() => expect(t.sockets).toHaveLength(2));
  });

  it('keeps a rejected key stopped on routine syncs and retries it after a re-verify', async () => {
    const t = setup({ checkKey: async () => 'rejected' });
    t.runner.sync();
    await vi.waitFor(() => expect(t.sockets).toHaveLength(1));
    t.sockets[0]!.drop(1006);
    await vi.waitFor(() => expect(t.runner.status(HUB.url).state).toBe('stopped'));
    t.runner.sync();
    await new Promise((r) => setTimeout(r, 5));
    expect(t.sockets).toHaveLength(1);

    const bridge = withRunnerOps(
      { list: () => [HUB], verify: async () => HUB } as unknown as RemoteHubService,
      t.runner,
    );
    await bridge.verify({ id: HUB.id });
    await vi.waitFor(() => expect(t.sockets).toHaveLength(2));
  });

  it('does not re-check the key when an authenticated connection drops', async () => {
    const checkKey = vi.fn(async () => 'rejected' as const);
    const t = setup({ checkKey });
    t.runner.sync();
    const socket = await connected(t);
    socket.drop(1006);
    expect(checkKey).not.toHaveBeenCalled();
    expect(t.timers).toHaveLength(1);
  });

  it('forwards turns for linked projects to the local server and refuses the rest', async () => {
    const t = setup();
    t.runner.sync();
    const socket = await connected(t);
    const turn: HubToRunnerFrame = {
      type: 'turn',
      turnId: 't1',
      sessionId: 's1',
      remoteProjectId: 'proj',
      agentId: 'proj-dev',
      agentRole: 'dev',
      engine: 'claude-code',
      model: null,
      message: 'go',
      systemPrompt: 'sys',
      cliSessionId: null,
    };
    socket.receive(turn);
    expect(t.forwarded).toEqual([
      { type: DESKTOP_RUNNER_IPC_IN, hubUrl: HUB.url, hubId: HUB.id, frame: turn },
    ]);

    socket.receive({ ...turn, turnId: 't2', remoteProjectId: 'elsewhere' });
    expect(t.forwarded).toHaveLength(1);
    expect(socket.sent.at(-1)).toMatchObject({
      type: 'turn-error',
      turnId: 't2',
      code: 'not_linked',
    });

    socket.receive({
      type: 'pty-open',
      sessionId: 's1',
      remoteProjectId: 'elsewhere',
      cols: 80,
      rows: 24,
    });
    expect(socket.sent.at(-1)).toMatchObject({ type: 'pty-error', sessionId: 's1' });
    expect(t.forwarded).toHaveLength(1);

    socket.receive({ type: 'preview-watch', sessionId: 's1', remoteProjectId: 'elsewhere' });
    expect(socket.sent.at(-1)).toMatchObject({
      type: 'preview-status',
      sessionId: 's1',
      server: 'failed',
      ports: [],
    });
    expect(t.forwarded).toHaveLength(1);
    socket.receive({ type: 'preview-watch', sessionId: 's1', remoteProjectId: 'proj' });
    expect(t.forwarded).toHaveLength(2);
  });

  it('reports a missing local server instead of dropping the turn', async () => {
    const t = setup({ forwardToServer: () => false });
    t.runner.sync();
    const socket = await connected(t);
    socket.receive({
      type: 'turn',
      turnId: 't1',
      sessionId: 's1',
      remoteProjectId: 'proj',
      agentId: 'a',
      engine: 'claude-code',
      model: null,
      message: 'go',
      systemPrompt: 'sys',
    });
    expect(socket.sent.at(-1)).toMatchObject({
      type: 'turn-error',
      code: 'local_server_unavailable',
    });
  });

  it('relays the local server replies to the right Hub and drops malformed ones', async () => {
    const t = setup();
    t.runner.sync();
    const socket = await connected(t);
    const frame: RunnerToHubFrame = { type: 'turn-done', turnId: 't1', sessionId: 's1' };
    expect(
      t.runner.handleServerMessage({ type: DESKTOP_RUNNER_IPC_OUT, hubUrl: HUB.url, frame }),
    ).toBe(true);
    expect(socket.sent.at(-1)).toEqual(frame);
    t.runner.handleServerMessage({
      type: DESKTOP_RUNNER_IPC_OUT,
      hubUrl: HUB.url,
      frame: { type: 'nope' },
    });
    expect(socket.sent.at(-1)).toEqual(frame);
    expect(t.runner.handleServerMessage({ type: 'agenthub:remote-hubs:request' })).toBe(false);
  });
});

describe('desktop runner settings', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'runner-settings-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('persists one machine id and local sessions per Hub, on by default and off once turned off', () => {
    let n = 0;
    const settings = createDesktopRunnerSettings(dir, () => `id-${++n}`);
    expect(settings.machineId()).toBe('id-1');
    expect(createDesktopRunnerSettings(dir, () => 'other').machineId()).toBe('id-1');
    expect(settings.isAllowed('https://hub.example.com')).toBe(true);
    settings.setAllowed('https://hub.example.com/', false);
    expect(createDesktopRunnerSettings(dir).isAllowed('https://hub.example.com')).toBe(false);
    settings.setAllowed('https://hub.example.com', true);
    expect(settings.isAllowed('https://hub.example.com')).toBe(true);
    // A public Hub over plain HTTP stays off whatever the file says.
    expect(settings.isAllowed('http://hub.example.com')).toBe(false);
    expect(readFileSync(path.join(dir, 'desktop-runner.json'), 'utf8')).not.toContain('ahub_');
  });

  it('keeps a Hub turned off under the old off-by-default settings off after upgrading', () => {
    const file = path.join(dir, 'desktop-runner.json');
    // What the previous release wrote: the user turned on one Hub, then
    // turned off another (which deleted its entry).
    writeFileSync(
      file,
      JSON.stringify({ machineId: 'm-1', allow: { 'https://on.example.com': true } }),
    );
    const settings = createDesktopRunnerSettings(dir);
    // Before the migration runs, the old meaning still holds.
    expect(settings.isAllowed('https://off.example.com')).toBe(false);
    expect(settings.isAllowed('https://on.example.com')).toBe(true);
    settings.migrateAllow(['https://off.example.com/', 'https://on.example.com']);
    const after = createDesktopRunnerSettings(dir);
    expect(after.isAllowed('https://off.example.com')).toBe(false);
    expect(after.isAllowed('https://on.example.com')).toBe(true);
    // A Hub signed in after the upgrade gets the new default.
    expect(after.isAllowed('https://new.example.com')).toBe(true);
    // Migrating again changes nothing, and switches work in the new format.
    after.migrateAllow(['https://new.example.com']);
    expect(after.isAllowed('https://new.example.com')).toBe(true);
    after.setAllowed('https://off.example.com', true);
    expect(after.isAllowed('https://off.example.com')).toBe(true);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({
      machineId: 'm-1',
      allowFormat: 2,
    });
  });

  it('keeps automated turns on by default and stores turning them off per Hub', () => {
    const settings = createDesktopRunnerSettings(dir);
    expect(settings.automatedTurnsAllowed('https://hub.example.com')).toBe(true);
    settings.setAutomatedTurnsAllowed('https://hub.example.com/', false);
    expect(createDesktopRunnerSettings(dir).automatedTurnsAllowed('https://hub.example.com')).toBe(
      false,
    );
    expect(settings.automatedTurnsAllowed('https://other.example.com')).toBe(true);
    settings.setAutomatedTurnsAllowed('https://hub.example.com', true);
    expect(settings.automatedTurnsAllowed('https://hub.example.com')).toBe(true);
  });

  it('leaves the epic worker cap unset by default and stores a clamped value per Hub', () => {
    const settings = createDesktopRunnerSettings(dir);
    const hub = 'https://hub.example.com';
    expect(settings.workerSessionCap(hub)).toBeNull();
    // Reading it does not write a default.
    expect(existsSync(path.join(dir, 'desktop-runner.json'))).toBe(false);
    settings.setWorkerSessionCap(`${hub}/`, 3);
    expect(createDesktopRunnerSettings(dir).workerSessionCap(hub)).toBe(3);
    expect(settings.workerSessionCap('https://other.example.com')).toBeNull();
    settings.setWorkerSessionCap(hub, 99);
    expect(settings.workerSessionCap(hub)).toBe(32);
    settings.setWorkerSessionCap(hub, 0);
    expect(settings.workerSessionCap(hub)).toBe(1);
    expect(() => settings.setWorkerSessionCap(hub, 'x' as unknown as number)).toThrow(/number/);
    settings.setWorkerSessionCap(hub, null);
    expect(settings.workerSessionCap(hub)).toBeNull();
    expect(JSON.parse(readFileSync(path.join(dir, 'desktop-runner.json'), 'utf8'))).toMatchObject({
      workerSessionCap: {},
    });
  });

  it('stores a review engine per Hub and refuses engines a review cannot use', () => {
    const settings = createDesktopRunnerSettings(dir);
    const hub = 'https://hub.example.com';
    expect(settings.reviewerEngine(hub)).toBeNull();
    settings.setReviewerEngine(`${hub}/`, 'claude-code');
    expect(createDesktopRunnerSettings(dir).reviewerEngine(hub)).toBe('claude-code');
    expect(settings.reviewerEngine('https://other.example.com')).toBeNull();
    expect(() => settings.setReviewerEngine(hub, 'gemini-cli')).toThrow(/reviewerEngine/);
    settings.setReviewerEngine(hub, null);
    expect(settings.reviewerEngine(hub)).toBeNull();
  });

  it('stores the unsent off and the first-turn notice per Hub', () => {
    const settings = createDesktopRunnerSettings(dir);
    expect(settings.automatedTurnsOffUnsent('https://hub.example.com')).toBe(false);
    settings.setAutomatedTurnsOffUnsent('https://hub.example.com/', true);
    expect(
      createDesktopRunnerSettings(dir).automatedTurnsOffUnsent('https://hub.example.com'),
    ).toBe(true);
    settings.setAutomatedTurnsOffUnsent('https://hub.example.com', false);
    expect(settings.automatedTurnsOffUnsent('https://hub.example.com')).toBe(false);

    expect(settings.claimFirstAutomatedTurnNotice('https://hub.example.com')).toBe(true);
    expect(
      createDesktopRunnerSettings(dir).claimFirstAutomatedTurnNotice('https://hub.example.com/'),
    ).toBe(false);
    expect(settings.claimFirstAutomatedTurnNotice('https://other.example.com')).toBe(true);
  });
});

describe('helpers', () => {
  it('builds the socket URL from the Hub base, keeping a path prefix', () => {
    expect(runnerSocketUrl('http://localhost:3051')).toBe(
      'ws://localhost:3051/api/desktop-runner/ws',
    );
    expect(runnerSocketUrl('https://example.com/hub/')).toBe(
      'wss://example.com/hub/api/desktop-runner/ws',
    );
    expect(runnerSocketUrl('ftp://x')).toBeNull();
  });

  it('lists only folders linked to the given Hub, by basename', () => {
    expect(
      linkedFolders(
        [
          { cwd: '/Users/ana/code/proj', remoteLink: { hubId: 'hub-1', projectId: 'proj' } },
          {
            cwd: '/Users/ana/other',
            remoteLink: { hubUrl: 'https://other.example.com', projectId: 'x' },
          },
          { cwd: '/Users/ana/plain' },
        ],
        HUB,
      ),
    ).toEqual([{ remoteProjectId: 'proj', folderName: 'proj' }]);
  });

  it('keeps the runner status on Hubs returned by re-verify and add', async () => {
    const order: string[] = [];
    const runner = {
      status: vi.fn(() => {
        order.push('status');
        return {
          allowed: true,
          automatedTurns: true,
          workerSessionCap: null,
          hubWorkerSessionCap: null,
          reviewerEngine: null,
          state: 'connecting' as const,
          message: null,
        };
      }),
      setAllowed: vi.fn(),
      setAutomatedTurnsAllowed: vi.fn(),
      setWorkerSessionCap: vi.fn(),
      setReviewerEngine: vi.fn(),
      sync: vi.fn(() => {
        order.push('sync');
      }),
    };
    const service = {
      list: () => [HUB],
      verify: vi.fn(async () => HUB),
      addManual: vi.fn(async () => ({ hub: HUB, replacedKeyRevoke: { status: 'skipped' } })),
    } as unknown as RemoteHubService;
    const bridge = withRunnerOps(service, runner);

    const verified = (await bridge.verify({ id: HUB.id })) as { runner?: unknown };
    expect(verified.runner).toEqual({
      allowed: true,
      automatedTurns: true,
      workerSessionCap: null,
      hubWorkerSessionCap: null,
      reviewerEngine: null,
      state: 'connecting',
      message: null,
    });
    // The status is read after the sync, so a retried runner shows as connecting.
    expect(order).toEqual(['sync', 'status']);

    const added = (await bridge.addManual({ url: HUB.url, apiKey: 'k' })) as {
      hub: { runner?: unknown };
      replacedKeyRevoke: unknown;
    };
    expect(added.hub.runner).toMatchObject({ allowed: true });
    expect(added.replacedKeyRevoke).toEqual({ status: 'skipped' });
  });

  it('names this machine for uploads whether or not local sessions are allowed', async () => {
    let allowed = true;
    const runner = {
      status: vi.fn(
        () => ({ allowed }) as ReturnType<Parameters<typeof withRunnerOps>[1]['status']>,
      ),
      setAllowed: vi.fn(),
      setAutomatedTurnsAllowed: vi.fn(),
      setWorkerSessionCap: vi.fn(),
      setReviewerEngine: vi.fn(),
      sync: vi.fn(),
    };
    const service = { list: () => [HUB] } as unknown as RemoteHubService;
    const bridge = withRunnerOps(service, runner, { id: () => 'mac-1', name: () => 'Studio Mac' });
    const expected = { machineId: 'mac-1', machineName: 'Studio Mac' };
    expect(bridge.runnerMachine!({ url: HUB.url })).toEqual(expected);
    allowed = false;
    expect(bridge.runnerMachine!({ url: HUB.url })).toEqual(expected);
    expect(() => bridge.runnerMachine!({})).toThrow(/url is required/);
    expect(withRunnerOps(service, runner).runnerMachine!({ url: HUB.url })).toBeNull();
  });

  it('adds the runner status and opt-in op to the Remote Hubs bridge', async () => {
    const runner = {
      status: vi.fn(() => ({
        allowed: true,
        automatedTurns: true,
        workerSessionCap: null,
        hubWorkerSessionCap: null,
        reviewerEngine: null,
        state: 'connected' as const,
        message: null,
      })),
      setAllowed: vi.fn(),
      setAutomatedTurnsAllowed: vi.fn(),
      setWorkerSessionCap: vi.fn(),
      setReviewerEngine: vi.fn(),
      sync: vi.fn(),
    };
    const service = {
      list: () => [HUB],
      remove: vi.fn(async () => ({ ok: true })),
    } as unknown as RemoteHubService;
    const bridge = withRunnerOps(service, runner);
    expect(bridge.list()[0]).toMatchObject({ id: 'hub-1', runner: { state: 'connected' } });
    expect(bridge.setRunnerAllowed!({ id: 'hub-1', allowed: true })).toMatchObject({ id: 'hub-1' });
    expect(runner.setAllowed).toHaveBeenCalledWith(HUB.url, true);
    expect(() => bridge.setRunnerAllowed!({ id: 'nope', allowed: true })).toThrow(/No remote Hub/);
    expect(() => bridge.setRunnerAllowed!({ id: 'hub-1', allowed: 'yes' })).toThrow(
      /true or false/,
    );
    expect(() => bridge.setRunnerAllowed!({ id: 'hub-1' })).toThrow(/true or false/);

    const insecure = { ...HUB, id: 'hub-http', url: 'http://hub.example.com' };
    const httpBridge = withRunnerOps(
      { list: () => [insecure] } as unknown as RemoteHubService,
      runner,
    );
    runner.setAllowed.mockClear();
    expect(() => httpBridge.setRunnerAllowed!({ id: 'hub-http', allowed: true })).toThrow(
      /plain HTTP/,
    );
    expect(runner.setAllowed).not.toHaveBeenCalled();
    httpBridge.setRunnerAllowed!({ id: 'hub-http', allowed: false });
    expect(runner.setAllowed).toHaveBeenCalledWith(insecure.url, false);
    bridge.setRunnerAllowed!({ id: 'hub-1', automatedTurns: false });
    expect(runner.setAutomatedTurnsAllowed).toHaveBeenCalledWith(HUB.url, false);
    await bridge.remove({ id: 'hub-1' });
    expect(runner.sync).toHaveBeenCalled();
  });

  it('allows automated turns only for a Hub that may run local sessions here', () => {
    const runner = {
      status: vi.fn(() => ({
        allowed: false,
        automatedTurns: false,
        workerSessionCap: null,
        hubWorkerSessionCap: null,
        reviewerEngine: null,
        state: 'off' as const,
        message: null,
      })),
      setAllowed: vi.fn(),
      setAutomatedTurnsAllowed: vi.fn(),
      setWorkerSessionCap: vi.fn(),
      setReviewerEngine: vi.fn(),
      sync: vi.fn(),
    };
    const service = { list: () => [HUB] } as unknown as RemoteHubService;
    const bridge = withRunnerOps(service, runner);
    expect(() => bridge.setRunnerAllowed!({ id: 'hub-1', automatedTurns: true })).toThrow(
      /Allow local sessions/,
    );
    expect(runner.setAutomatedTurnsAllowed).not.toHaveBeenCalled();
    // Turning it off is always allowed.
    bridge.setRunnerAllowed!({ id: 'hub-1', automatedTurns: false });
    expect(runner.setAutomatedTurnsAllowed).toHaveBeenCalledWith(HUB.url, false);
  });

  it('validates the epic worker cap and needs automated turns on to set one', () => {
    let status = {
      allowed: true,
      automatedTurns: true,
      workerSessionCap: null as number | null,
      hubWorkerSessionCap: null,
      reviewerEngine: null,
      state: 'connected' as const,
      message: null,
    };
    const runner = {
      status: vi.fn(() => status),
      setAllowed: vi.fn(),
      setAutomatedTurnsAllowed: vi.fn(),
      setWorkerSessionCap: vi.fn(),
      setReviewerEngine: vi.fn(),
      sync: vi.fn(),
    };
    const service = { list: () => [HUB] } as unknown as RemoteHubService;
    const bridge = withRunnerOps(service, runner);
    bridge.setRunnerAllowed!({ id: 'hub-1', workerSessionCap: 3 });
    expect(runner.setWorkerSessionCap).toHaveBeenLastCalledWith(HUB.url, 3);
    bridge.setRunnerAllowed!({ id: 'hub-1', workerSessionCap: 40 });
    expect(runner.setWorkerSessionCap).toHaveBeenLastCalledWith(HUB.url, 32);
    bridge.setRunnerAllowed!({ id: 'hub-1', workerSessionCap: -2 });
    expect(runner.setWorkerSessionCap).toHaveBeenLastCalledWith(HUB.url, 1);
    bridge.setRunnerAllowed!({ id: 'hub-1', workerSessionCap: 2.6 });
    expect(runner.setWorkerSessionCap).toHaveBeenLastCalledWith(HUB.url, 3);
    for (const bad of ['3', Number.NaN, true, {}]) {
      expect(() => bridge.setRunnerAllowed!({ id: 'hub-1', workerSessionCap: bad })).toThrow(
        /number/,
      );
    }
    expect(runner.setWorkerSessionCap).toHaveBeenCalledTimes(4);

    status = { ...status, automatedTurns: false };
    expect(() => bridge.setRunnerAllowed!({ id: 'hub-1', workerSessionCap: 2 })).toThrow(
      /Allow automated turns/,
    );
    // Going back to the Hub default is always allowed.
    bridge.setRunnerAllowed!({ id: 'hub-1', workerSessionCap: null });
    expect(runner.setWorkerSessionCap).toHaveBeenLastCalledWith(HUB.url, null);
  });
});

describe('sendToServerProcess', () => {
  const msg = { type: DESKTOP_RUNNER_IPC_HUB_CLOSED, hubUrl: HUB.url } as const;

  it('treats send() returning false as queued backpressure, not failure', () => {
    const onFailed = vi.fn();
    let cb!: (err: Error | null) => void;
    const proc = {
      connected: true,
      send: vi.fn((_m: unknown, callback: (err: Error | null) => void) => {
        cb = callback;
        return false;
      }),
    };
    expect(sendToServerProcess(proc, msg, onFailed)).toBe(true);
    cb(null);
    expect(onFailed).not.toHaveBeenCalled();
  });

  it('reports a delivery error from the callback, and refuses when not connected', () => {
    const onFailed = vi.fn();
    const proc = {
      connected: true,
      send: (_m: unknown, callback: (err: Error | null) => void) => {
        callback(new Error('EPIPE'));
        return true;
      },
    };
    expect(sendToServerProcess(proc, msg, onFailed)).toBe(true);
    expect(onFailed).toHaveBeenCalledWith(expect.objectContaining({ message: 'EPIPE' }));
    expect(sendToServerProcess({ connected: false, send: proc.send }, msg)).toBe(false);
    expect(sendToServerProcess(null, msg)).toBe(false);
    expect(
      sendToServerProcess(
        {
          connected: true,
          send: () => {
            throw new Error('channel closed');
          },
        },
        msg,
      ),
    ).toBe(false);
  });
});

describe('Finalize hand-off pushes', () => {
  const SHA = 'd'.repeat(40);
  const pushFrame = (remoteProjectId = 'proj'): HubToRunnerFrame => ({
    type: 'push-branch',
    requestId: 'req-1',
    sessionId: 'sess-1',
    remoteProjectId,
    target: 'hub',
    protectedBranches: ['main'],
  });
  const results = (socket: FakeSocket) => socket.sent.filter((f) => f.type === 'push-result');

  it('offers session-handoff only when main can push', async () => {
    const without = setup();
    without.runner.sync();
    const plain = await connected(without);
    const hello = plain.sent.find((f) => f.type === 'hello');
    expect(hello && 'capabilities' in hello ? hello.capabilities : []).not.toContain(
      'session-handoff',
    );

    const withPush = setup({ pushBranch: async () => ({ ok: true }) });
    withPush.runner.sync();
    const socket = await connected(withPush);
    const hello2 = socket.sent.find((f) => f.type === 'hello');
    expect(hello2 && 'capabilities' in hello2 ? hello2.capabilities : []).toContain(
      'session-handoff',
    );
  });

  it('refuses a project with no linked folder before the local server sees it', async () => {
    const t = setup({ pushBranch: async () => ({ ok: true }) });
    t.runner.sync();
    const socket = await connected(t);
    socket.receive(pushFrame('elsewhere'));
    expect(results(socket)).toEqual([
      expect.objectContaining({ ok: false, code: 'not_linked', requestId: 'req-1' }),
    ]);
    expect(t.forwarded).toEqual([]);
  });

  it('forwards the check to the local server, pushes what it names, and answers the Hub', async () => {
    const pushBranch = vi.fn(async () => ({ ok: true as const }));
    const t = setup({ pushBranch });
    t.runner.sync();
    const socket = await connected(t);
    socket.receive(pushFrame());
    expect(t.forwarded).toEqual([
      expect.objectContaining({ type: DESKTOP_RUNNER_IPC_IN, frame: pushFrame() }),
    ]);

    t.runner.handleServerMessage({
      type: DESKTOP_RUNNER_IPC_PUSH,
      hubUrl: HUB.url,
      requestId: 'req-1',
      sessionId: 'sess-1',
      remoteProjectId: 'proj',
      target: 'hub',
      cwd: '/Users/ana/app-session',
      branch: 'feat/x',
      headSha: SHA,
      protectedBranches: ['main'],
    });
    await vi.waitFor(() => expect(results(socket)).toHaveLength(1));
    expect(pushBranch).toHaveBeenCalledWith({
      hubUrl: HUB.url,
      projectId: 'proj',
      target: 'hub',
      cwd: '/Users/ana/app-session',
      branch: 'feat/x',
      headSha: SHA,
      protectedBranches: ['main'],
    });
    expect(results(socket)[0]).toEqual({
      type: 'push-result',
      requestId: 'req-1',
      sessionId: 'sess-1',
      ok: true,
      branch: 'feat/x',
      headSha: SHA,
    });
  });

  it('reports a failed push without the local path', async () => {
    const t = setup({
      pushBranch: async () => ({ ok: false, error: 'Could not push feat/x to the Hub: rejected' }),
    });
    t.runner.sync();
    const socket = await connected(t);
    t.runner.handleServerMessage({
      type: DESKTOP_RUNNER_IPC_PUSH,
      hubUrl: HUB.url,
      requestId: 'req-2',
      sessionId: 'sess-1',
      remoteProjectId: 'proj',
      target: 'hub',
      cwd: '/Users/ana/app-session',
      branch: 'feat/x',
      headSha: SHA,
    });
    await vi.waitFor(() => expect(results(socket)).toHaveLength(1));
    expect(results(socket)[0]).toMatchObject({
      ok: false,
      code: 'push_failed',
      message: 'Could not push feat/x to the Hub: rejected',
    });
  });
});

describe('worktree cleanups', () => {
  const cleanupFrame = (remoteProjectId = 'proj'): HubToRunnerFrame => ({
    type: 'worktree-cleanup',
    cleanupId: 'c-1',
    sessionId: 'abcd1234-0000-4000-8000-000000000000',
    remoteProjectId,
    worktreeName: 'session-abcd1234',
    pushedSha: null,
  });
  const results = (socket: FakeSocket) =>
    socket.sent.filter((f) => f.type === 'worktree-cleanup-result');

  it("offers session-cleanup and forwards a linked project's cleanup to the local server", async () => {
    const t = setup();
    t.runner.sync();
    const socket = await connected(t);
    const hello = socket.sent.find((f) => f.type === 'hello');
    expect(hello && 'capabilities' in hello ? hello.capabilities : []).toContain('session-cleanup');
    socket.receive(cleanupFrame());
    expect(t.forwarded).toEqual([expect.objectContaining({ frame: cleanupFrame() })]);
    expect(results(socket)).toEqual([]);
  });

  it('answers busy while a Code mode window is open on the session', async () => {
    const open = new Set(['abcd1234-0000-4000-8000-000000000000']);
    const t = setup({ isCodeModeOpen: (id) => open.has(id) });
    t.runner.sync();
    const socket = await connected(t);
    socket.receive(cleanupFrame());
    expect(results(socket)).toEqual([
      expect.objectContaining({ cleanupId: 'c-1', outcome: 'busy' }),
    ]);
    expect(t.forwarded).toEqual([]);

    open.clear();
    socket.receive(cleanupFrame());
    expect(t.forwarded).toEqual([expect.objectContaining({ frame: cleanupFrame() })]);
  });

  it('answers a removal confirm itself, as in use, once a Code mode window opened', async () => {
    const open = new Set<string>();
    const t = setup({ isCodeModeOpen: (id) => open.has(id) });
    t.runner.sync();
    const socket = await connected(t);
    const confirm = {
      type: 'worktree-cleanup-confirm' as const,
      cleanupId: 'c-1',
      sessionId: 'abcd1234-0000-4000-8000-000000000000',
    };

    socket.receive(cleanupFrame());
    open.add(confirm.sessionId);
    t.runner.handleServerMessage({ type: DESKTOP_RUNNER_IPC_OUT, hubUrl: HUB.url, frame: confirm });

    expect(socket.sent.some((f) => f.type === 'worktree-cleanup-confirm')).toBe(false);
    expect(t.forwarded.at(-1)).toMatchObject({
      frame: { type: 'worktree-cleanup-confirmed', proceed: false, inUse: true },
    });

    open.clear();
    t.runner.handleServerMessage({ type: DESKTOP_RUNNER_IPC_OUT, hubUrl: HUB.url, frame: confirm });
    expect(socket.sent.at(-1)).toEqual(confirm);
  });

  it('answers not_linked for a project with no linked folder', async () => {
    const t = setup();
    t.runner.sync();
    const socket = await connected(t);
    socket.receive(cleanupFrame('elsewhere'));
    expect(results(socket)).toEqual([
      expect.objectContaining({ cleanupId: 'c-1', outcome: 'not_linked' }),
    ]);
    expect(t.forwarded).toEqual([]);
  });
});

describe('Finalize review diffs', () => {
  const diffFrame = (remoteProjectId = 'proj'): HubToRunnerFrame => ({
    type: 'review-diff',
    requestId: 'rd-1',
    sessionId: 'sess-1',
    remoteProjectId,
    baseBranch: 'main',
  });

  it('offers review-turn and forwards a review diff request to the local server', async () => {
    const t = setup();
    t.runner.sync();
    const socket = await connected(t);
    const hello = socket.sent.find((f) => f.type === 'hello');
    expect(hello && 'capabilities' in hello ? hello.capabilities : []).toContain('review-turn');
    socket.receive(diffFrame());
    expect(t.forwarded).toEqual([
      expect.objectContaining({ type: DESKTOP_RUNNER_IPC_IN, frame: diffFrame() }),
    ]);
  });

  it('refuses a project with no linked folder before the local server sees it', async () => {
    const t = setup();
    t.runner.sync();
    const socket = await connected(t);
    socket.receive(diffFrame('elsewhere'));
    expect(socket.sent.filter((f) => f.type === 'review-diff-result')).toEqual([
      expect.objectContaining({ ok: false, code: 'not_linked', requestId: 'rd-1' }),
    ]);
    expect(t.forwarded).toEqual([]);
  });
});

describe('browser Code view file ops', () => {
  const filesFrame = (remoteProjectId = 'proj'): HubToRunnerFrame => ({
    type: 'code-files',
    requestId: 'cf-1',
    sessionId: 'sess-1',
    remoteProjectId,
    op: 'read',
    path: 'src/a.ts',
  });

  it('offers code-files and forwards the op to the local server', async () => {
    const t = setup();
    t.runner.sync();
    const socket = await connected(t);
    const hello = socket.sent.find((f) => f.type === 'hello');
    expect(hello && 'capabilities' in hello ? hello.capabilities : []).toContain('code-files');
    socket.receive(filesFrame());
    expect(t.forwarded).toEqual([
      expect.objectContaining({ type: DESKTOP_RUNNER_IPC_IN, frame: filesFrame() }),
    ]);
  });

  it('answers 404 for a project with no linked folder before the local server sees it', async () => {
    const t = setup();
    t.runner.sync();
    const socket = await connected(t);
    socket.receive(filesFrame('elsewhere'));
    expect(socket.sent.filter((f) => f.type === 'code-files-result')).toEqual([
      expect.objectContaining({ status: 404, requestId: 'cf-1' }),
    ]);
    expect(t.forwarded).toEqual([]);
  });
});

describe('on-demand review branch lists', () => {
  const listFrame = (remoteProjectId = 'proj'): HubToRunnerFrame => ({
    type: 'review-branches',
    requestId: 'rb-1',
    sessionId: 'sess-1',
    remoteProjectId,
    query: 'rel',
  });

  it('offers review-branches and forwards the request to the local server', async () => {
    const t = setup();
    t.runner.sync();
    const socket = await connected(t);
    const hello = socket.sent.find((f) => f.type === 'hello');
    expect(hello && 'capabilities' in hello ? hello.capabilities : []).toContain('review-branches');
    socket.receive(listFrame());
    expect(t.forwarded).toEqual([
      expect.objectContaining({ type: DESKTOP_RUNNER_IPC_IN, frame: listFrame() }),
    ]);
  });

  it('refuses a project with no linked folder before the local server sees it', async () => {
    const t = setup();
    t.runner.sync();
    const socket = await connected(t);
    socket.receive(listFrame('elsewhere'));
    expect(socket.sent.filter((f) => f.type === 'review-branches-result')).toEqual([
      expect.objectContaining({ ok: false, code: 'not_linked', requestId: 'rb-1' }),
    ]);
    expect(t.forwarded).toEqual([]);
  });
});

describe('Finalize git steps on the machine', () => {
  const gitFrame = (remoteProjectId = 'proj'): HubToRunnerFrame => ({
    type: 'finalize-git',
    requestId: 'fg-1',
    sessionId: 'sess-1',
    remoteProjectId,
    op: 'rebase',
    baseBranch: 'main',
  });

  it('offers finalize-local only with the hand-off push, and forwards the request', async () => {
    const plain = setup();
    plain.runner.sync();
    const plainSocket = await connected(plain);
    const hello = plainSocket.sent.find((f) => f.type === 'hello');
    expect(hello && 'capabilities' in hello ? hello.capabilities : []).not.toContain(
      'finalize-local',
    );

    const t = setup({ pushBranch: async () => ({ ok: true }) });
    t.runner.sync();
    const socket = await connected(t);
    const hello2 = socket.sent.find((f) => f.type === 'hello');
    expect(hello2 && 'capabilities' in hello2 ? hello2.capabilities : []).toContain(
      'finalize-local',
    );
    socket.receive(gitFrame());
    expect(t.forwarded).toEqual([
      expect.objectContaining({ type: DESKTOP_RUNNER_IPC_IN, frame: gitFrame() }),
    ]);
  });

  it('refuses a project with no linked folder before the local server sees it', async () => {
    const t = setup({ pushBranch: async () => ({ ok: true }) });
    t.runner.sync();
    const socket = await connected(t);
    socket.receive(gitFrame('elsewhere'));
    expect(socket.sent.filter((f) => f.type === 'finalize-git-result')).toEqual([
      expect.objectContaining({ ok: false, code: 'not_linked', requestId: 'fg-1' }),
    ]);
    expect(t.forwarded).toEqual([]);
  });
});

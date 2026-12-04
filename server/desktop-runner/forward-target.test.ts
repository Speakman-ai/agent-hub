import { afterEach, describe, expect, it } from 'vitest';
import { DesktopRunnerRegistry, type RunnerRegistration } from './registry.js';
import { checkDesktopRunForward, type DesktopRunForwardInput } from './forward-target.js';

const registry = new DesktopRunnerRegistry();
let reg: RunnerRegistration | null = null;
afterEach(() => {
  reg?.unregister();
  reg = null;
});

const input = (over: Partial<DesktopRunForwardInput> = {}): DesktopRunForwardInput => ({
  callerUserId: 'alice',
  ownerUserId: 'alice',
  machineId: 'mac-1',
  projectId: 'p1',
  agentRole: 'dev',
  sessionMode: 'chat',
  workflowProject: false,
  epicCard: false,
  ...over,
});

function connect(capabilities: Array<'turn-access'> = ['turn-access']) {
  reg = registry.register(
    {
      userId: 'alice',
      machineId: 'mac-1',
      machineName: 'Alice Mac',
      appVersion: '1',
      folders: [{ remoteProjectId: 'p1', folderName: 'p1' }],
      capabilities,
    },
    { send: () => true, close: () => {} },
  );
}

describe('checkDesktopRunForward', () => {
  it("accepts the owner's own connected machine with the project linked", () => {
    connect();
    expect(checkDesktopRunForward(input(), registry)).toEqual({
      ok: true,
      machineId: 'mac-1',
      machineName: 'Alice Mac',
    });
    expect(checkDesktopRunForward(input({ sessionMode: 'orchestrate' }), registry).ok).toBe(true);
  });

  it("sends an epic card's worker to the cloud", () => {
    connect();
    expect(checkDesktopRunForward(input({ epicCard: true }), registry)).toMatchObject({
      ok: false,
      status: 409,
      error: "An epic card's worker starts in the cloud. Forward it to Cloud.",
    });
  });

  it('refuses another user, a closed mode, an offline machine and an outdated app', () => {
    connect();
    expect(checkDesktopRunForward(input({ callerUserId: 'bob' }), registry)).toMatchObject({
      status: 403,
    });
    expect(checkDesktopRunForward(input({ callerUserId: null }), registry)).toMatchObject({
      status: 403,
    });
    expect(checkDesktopRunForward(input({ sessionMode: 'design' }), registry)).toMatchObject({
      status: 400,
    });
    expect(checkDesktopRunForward(input({ machineId: 'mac-2' }), registry)).toMatchObject({
      status: 409,
    });
    reg!.unregister();
    connect([]);
    expect(checkDesktopRunForward(input({ sessionMode: 'consult' }), registry)).toMatchObject({
      status: 400,
      error: expect.stringMatching(/^Update the Agent Hub desktop app/),
    });
    expect(checkDesktopRunForward(input(), registry).ok).toBe(true);
  });
});

import { describe, expect, it } from 'vitest';
import {
  agentChatReadinessFor,
  chooseSetupEngine,
  desktopSetupSteps,
  shouldShowDesktopSetupOnLaunch,
  type SetupEngineCheck,
} from './desktopSetup.js';

type Present = 'absent' | 'broken' | 'usable';
type SignIn = 'yes' | 'no' | 'unknown';

function claude(present: Present, signIn: SignIn): SetupEngineCheck {
  if (present === 'absent') return { engine: 'claude-code', status: 'not_installed' };
  if (present === 'broken') return { engine: 'claude-code', status: 'broken_install' };
  if (signIn === 'no') return { engine: 'claude-code', status: 'not_signed_in' };
  return {
    engine: 'claude-code',
    status: 'ready',
    auth: signIn === 'yes' ? 'signed_in' : 'unknown',
  };
}

const others: SetupEngineCheck[] = [
  { engine: 'codex-cli', status: 'not_installed' },
  { engine: 'cursor-agent', status: 'not_installed' },
  { engine: 'grok-cli', status: 'not_installed' },
];

const byId = (plan: ReturnType<typeof desktopSetupSteps>, id: string) =>
  plan.rows.find((r) => r.id === id);

describe('desktopSetupSteps', () => {
  const presents: Present[] = ['absent', 'broken', 'usable'];
  const signIns: SignIn[] = ['yes', 'no', 'unknown'];
  for (const present of presents) {
    for (const signIn of present === 'usable' ? signIns : (['yes'] as SignIn[])) {
      for (const key of [true, false]) {
        for (const importSource of [true, false]) {
          for (const hubConnected of [true, false]) {
            const name = `CLI ${present}, signed in ${present === 'usable' ? signIn : 'n/a'}, key ${key}, import ${importSource}, hub ${hubConnected}`;
            it(name, () => {
              const plan = desktopSetupSteps({
                engines: [claude(present, signIn), ...others],
                providerKeyPresent: key,
                importSourceFound: importSource,
                hubConnected,
              });
              const cli = byId(plan, 'agent-cli')!;
              const auth = byId(plan, 'sign-in')!;
              const ai = byId(plan, 'editor-ai')!;

              // Editor AI never depends on the agent CLI, and says so.
              expect(ai.state).toBe(key ? 'done' : 'optional');
              expect(ai.detail).toMatch(/agent CLI/);

              // The import row appears only when there is something to import.
              expect(!!byId(plan, 'import')).toBe(importSource);

              if (present !== 'usable') {
                expect(cli.state).toBe('action');
                expect(auth.state).toBe('waiting');
                expect(plan.engine).toBeNull();
                expect(plan.agentChat).toMatchObject({ ready: false, row: { id: 'agent-cli' } });
                // An exact next step and the PATH setting are offered.
                expect(cli.steps.some((s) => s.kind === 'command')).toBe(true);
                expect(cli.steps.some((s) => s.kind === 'settings')).toBe(true);
                return;
              }
              expect(cli.state).toBe('done');
              expect(cli.engineChoices).toEqual(['claude-code']);
              expect(plan.engine).toBe('claude-code');
              if (signIn === 'yes') {
                expect(auth.state).toBe('done');
                expect(plan.agentChat).toEqual({ ready: true, engine: 'claude-code', row: null });
              } else if (signIn === 'no') {
                expect(auth.state).toBe('action');
                expect(auth.steps).toContainEqual(
                  expect.objectContaining({ kind: 'command', command: 'claude auth login' }),
                );
                expect(plan.agentChat).toMatchObject({ ready: false, row: { id: 'sign-in' } });
              } else {
                expect(auth.state).toBe('unknown');
                expect(auth.steps[0]).toEqual({
                  kind: 'test',
                  label: 'Test',
                  engine: 'claude-code',
                });
                expect(plan.agentChat).toMatchObject({ ready: 'unknown', row: { id: 'sign-in' } });
              }
            });
          }
        }
      }
    }
  }

  it('points a signed-out local session at the CLI on this computer, not at Settings', () => {
    const { row } = agentChatReadinessFor('claude-code', {
      engines: [{ engine: 'claude-code', status: 'not_signed_in' }],
      providerKeyPresent: false,
      importSourceFound: false,
    });
    expect(row?.title).toBe('Sign in to Claude Code');
    expect(row?.steps.map((step) => step.kind)).toEqual(['command']);
  });

  it('a test request settles an unknown sign-in either way', () => {
    const engines: SetupEngineCheck[] = [{ engine: 'grok-cli', status: 'ready', auth: 'unknown' }];
    const base = { engines, providerKeyPresent: false, importSourceFound: false };
    expect(desktopSetupSteps({ ...base, tests: { 'grok-cli': 'passed' } }).agentChat.ready).toBe(
      true,
    );
    const failed = desktopSetupSteps({ ...base, tests: { 'grok-cli': 'failed' } });
    expect(failed.agentChat.ready).toBe(false);
    expect(failed.rows[1].steps).toContainEqual(expect.objectContaining({ kind: 'test' }));
  });

  it('an API key counts as signed in', () => {
    const plan = desktopSetupSteps({
      engines: [{ engine: 'codex-cli', status: 'ready', auth: 'api_key' }],
      providerKeyPresent: false,
      importSourceFound: false,
    });
    expect(plan.rows[1]).toMatchObject({ state: 'done', detail: expect.stringMatching(/API key/) });
  });

  it('names macOS PATH when no CLI is found on a Mac', () => {
    const plan = desktopSetupSteps({
      engines: others,
      providerKeyPresent: false,
      importSourceFound: false,
      platform: 'darwin',
    });
    expect(plan.rows[0].steps.at(-1)).toMatchObject({
      kind: 'settings',
      view: 'settings:general',
      label: expect.stringMatching(/PATH/),
    });
  });

  it('uses Windows install commands on Windows', () => {
    const plan = desktopSetupSteps({
      engines: others,
      providerKeyPresent: false,
      importSourceFound: false,
      platform: 'win32',
    });
    expect(plan.rows[0].steps).toContainEqual(
      expect.objectContaining({ command: 'irm https://claude.ai/install.ps1 | iex' }),
    );
  });

  it('no new copy uses em or en dashes', () => {
    const plan = desktopSetupSteps({
      engines: [claude('usable', 'unknown'), ...others],
      providerKeyPresent: false,
      importSourceFound: true,
    });
    expect(JSON.stringify(plan)).not.toMatch(/[–—]/);
  });
});

describe('chooseSetupEngine', () => {
  const engines: SetupEngineCheck[] = [
    { engine: 'claude-code', status: 'not_signed_in' },
    { engine: 'codex-cli', status: 'ready', auth: 'signed_in' },
    { engine: 'cursor-agent', status: 'not_installed' },
  ];
  it('keeps the user pick when it starts', () => {
    expect(chooseSetupEngine(engines, 'claude-code')).toBe('claude-code');
  });
  it('falls back to a signed-in engine when the pick does not start', () => {
    expect(chooseSetupEngine(engines, 'cursor-agent')).toBe('codex-cli');
    expect(chooseSetupEngine(engines, null)).toBe('codex-cli');
  });
});

describe('agentChatReadinessFor', () => {
  const facts = {
    engines: [
      { engine: 'claude-code', status: 'ready', auth: 'signed_in' },
      { engine: 'codex-cli', status: 'not_installed' },
    ] as SetupEngineCheck[],
    providerKeyPresent: true,
    importSourceFound: false,
  };
  it('blocks a session whose engine is not installed, even when another engine works', () => {
    const r = agentChatReadinessFor('codex-cli', facts);
    expect(r.ready).toBe(false);
    expect(r.row?.detail).toMatch(/Codex, which is not installed/);
    expect(r.row?.steps[0]).toMatchObject({ command: 'npm install -g @openai/codex' });
  });
  it('is ready for a signed-in engine', () => {
    expect(agentChatReadinessFor('claude-code', facts)).toEqual({
      ready: true,
      engine: 'claude-code',
      row: null,
    });
  });
  it('does not block an engine the check does not cover', () => {
    expect(agentChatReadinessFor('muse-code', facts).ready).toBe('unknown');
  });
});

describe('shouldShowDesktopSetupOnLaunch', () => {
  const base = { localUi: true, hasProjects: false, hubConnected: false, dismissed: false };
  it('shows on a fresh local install', () => {
    expect(shouldShowDesktopSetupOnLaunch(base)).toBe(true);
  });
  it.each([
    ['an existing project', { hasProjects: true }],
    ['a remote Hub page', { localUi: false }],
    ['a connected Hub', { hubConnected: true }],
    ['setup skipped before', { dismissed: true }],
  ])('stays hidden with %s', (_label, change) => {
    expect(shouldShowDesktopSetupOnLaunch({ ...base, ...change })).toBe(false);
  });
});

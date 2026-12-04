import { describe, expect, it } from 'vitest';
import {
  classifyEngineStartFailure,
  engineStartFailureMessage,
  ENGINE_START_FAILURE_KINDS,
  sanitizeFailureText,
} from './engineStartFailure';
import { CODEX_LAUNCHER_DUMP } from './__fixtures__/codexLauncherDump';

const INTERNALS = [
  /\/opt\//,
  /\/Applications\//,
  /spawnargs/,
  /--skip-git-repo-check/,
  /shell_environment_policy/,
  /gpt-6-astra/,
  /node:internal/,
  /errno/,
  /\bat\s+ChildProcess/,
];

describe('classifyEngineStartFailure', () => {
  it('reads a launcher whose native binary is missing as a broken install', () => {
    expect(classifyEngineStartFailure({ text: CODEX_LAUNCHER_DUMP })).toBe('broken_install');
  });

  it('reads ENOENT on the engine path itself as not installed', () => {
    expect(classifyEngineStartFailure({ code: 'ENOENT', ownSpawn: true })).toBe('not_installed');
  });

  it('reads a sign-in failure', () => {
    expect(classifyEngineStartFailure({ text: 'Not logged in. Run codex login.' })).toBe(
      'not_signed_in',
    );
    expect(classifyEngineStartFailure({ text: '{"loggedIn": false}' })).toBe('not_signed_in');
  });

  it('reads a hang as failed to start and ordinary errors as nothing', () => {
    expect(classifyEngineStartFailure({ timedOut: true })).toBe('failed_to_start');
    expect(classifyEngineStartFailure({ text: 'rate limited, try later' })).toBeNull();
  });
});

describe('engineStartFailureMessage', () => {
  it('names the engine and the machine and says what to do', () => {
    expect(
      engineStartFailureMessage({
        engine: 'codex-cli',
        kind: 'broken_install',
        machine: 'Ryans-MBP',
        purpose: 'review',
      }),
    ).toBe(
      'Codex could not start on Ryans-MBP. Its install looks incomplete. Reinstall the Codex CLI on that computer, or review with another engine.',
    );
  });

  it('never carries internals and has no dashes, for every class and purpose', () => {
    for (const kind of ENGINE_START_FAILURE_KINDS) {
      for (const purpose of ['review', 'finalize', 'turn'] as const) {
        const text = engineStartFailureMessage({
          engine: 'codex-cli',
          kind,
          machine: 'Ryans-MBP',
          purpose,
          ref: 'ab12cd34',
        });
        expect(text).toMatch(/^Codex /);
        expect(text).toContain('Ryans-MBP');
        for (const re of INTERNALS) expect(text).not.toMatch(re);
        expect(text).not.toMatch(/[\u2013\u2014]/);
      }
    }
  });
});

describe('sanitizeFailureText', () => {
  it('drops stack, fields, spawn arguments and paths from the reported dump', () => {
    const out = sanitizeFailureText(CODEX_LAUNCHER_DUMP);
    expect(out).toBe('Error: spawn a local file ENOENT');
    for (const re of INTERNALS) expect(out).not.toMatch(re);
  });

  it('keeps an ordinary one line reason', () => {
    expect(sanitizeFailureText('A turn is already running.')).toBe('A turn is already running.');
  });

  it('removes Windows paths', () => {
    expect(sanitizeFailureText('cannot open C:\\Users\\me\\codex.exe now')).toBe(
      'cannot open a local file now',
    );
  });
});

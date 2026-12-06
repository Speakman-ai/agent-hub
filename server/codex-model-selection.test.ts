import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { resolveCodexModelSelection } from './codex-model-selection.js';

describe('resolveCodexModelSelection', () => {
  const tempHomes: string[] = [];

  afterEach(() => {
    for (const home of tempHomes.splice(0)) rmSync(home, { recursive: true, force: true });
  });

  function makeCodexHome(authMode: 'chatgpt' | 'apikey', models: string[]): string {
    const home = mkdtempSync(join(tmpdir(), 'agent-hub-codex-selection-'));
    tempHomes.push(home);
    writeFileSync(join(home, 'auth.json'), JSON.stringify({ auth_mode: authMode }));
    mkdirSync(home, { recursive: true });
    writeFileSync(
      join(home, 'models_cache.json'),
      JSON.stringify({ models: models.map((slug) => ({ slug })) }),
    );
    return home;
  }

  it.each(['gpt-6.2-sol', 'gpt-6.1-terra'])(
    'forwards %s only for an account advertising it',
    (model) => {
      const supportedHome = makeCodexHome('chatgpt', [model]);
      const unsupportedHome = makeCodexHome('chatgpt', ['gpt-6-astra', 'gpt-6-sol']);
      expect(resolveCodexModelSelection(model, { CODEX_HOME: supportedHome }).passModel).toBe(true);
      expect(resolveCodexModelSelection(model, { CODEX_HOME: unsupportedHome }).passModel).toBe(
        false,
      );
    },
  );

  it('uses the spawn environment home for a per-user GPT-6.2 capability check', () => {
    const home = makeCodexHome('chatgpt', ['gpt-6.2-astra']);

    const selection = resolveCodexModelSelection('gpt-6.2-astra', { CODEX_HOME: home });

    expect(selection).toEqual({
      passModel: true,
      authMode: 'chatgpt',
      codexHome: home,
    });
  });

  it('uses the spawn home auth mode when the process home is different', () => {
    const home = makeCodexHome('chatgpt', ['gpt-6-sol']);

    const selection = resolveCodexModelSelection('gpt-6.2-astra', { CODEX_HOME: home });

    expect(selection.authMode).toBe('chatgpt');
    expect(selection.passModel).toBe(false);
  });

  it('honors a resolved host Codex home even when HOME points elsewhere', () => {
    const home = makeCodexHome('chatgpt', ['gpt-6-sol']);
    const processHome = makeCodexHome('apikey', ['gpt-6.2-astra']);

    const selection = resolveCodexModelSelection('gpt-6.2-astra', { HOME: processHome }, home);

    expect(selection.codexHome).toBe(home);
    expect(selection.authMode).toBe('chatgpt');
    expect(selection.passModel).toBe(false);
  });
});

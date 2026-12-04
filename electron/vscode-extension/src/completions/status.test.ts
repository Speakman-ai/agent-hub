import type { AiError } from '../../../code-mode-ai-protocol.js';
import { enabledFor, readCompletionSettings } from './settings.js';
import { DEFAULT_IGNORE_GLOBS } from './skip.js';
import { completionStatus, type CompletionStatusInput } from './status.js';

function status(over: Partial<CompletionStatusInput> = {}, error: AiError | null = null) {
  return completionStatus({
    enabled: true,
    languageId: 'typescript',
    languageEnabled: true,
    inlineSuggestEnabled: true,
    engine: { busy: false, error, pausedUntil: null },
    now: 0,
    ...over,
  });
}

describe('completionStatus', () => {
  it('shows on, off, off for a language and busy', () => {
    expect(status().kind).toBe('on');
    expect(status({ enabled: false }).kind).toBe('off');
    expect(status({ languageEnabled: false }).tooltip).toContain('off for typescript');
    expect(status({ engine: { busy: true, error: null, pausedUntil: null } }).kind).toBe('busy');
  });

  it('opens Settings, AI providers for errors the user fixes there', () => {
    for (const kind of ['no_provider', 'bad_key', 'no_access'] as const) {
      const s = status({}, { kind, message: 'The key was refused.' });
      expect(s.opensProviders).toBe(true);
      expect(s.warning).toBe(true);
    }
    expect(status({}, { kind: 'no_provider', message: 'x' }).kind).toBe('no-provider');
    expect(status({}, { kind: 'bad_key', message: 'The key was refused.' }).tooltip).toContain(
      'The key was refused.',
    );
  });

  it('counts down a rate-limit pause', () => {
    const error: AiError = { kind: 'rate_limited', message: 'Slow down.', retryAfterSeconds: 20 };
    const paused = status({ engine: { busy: false, error, pausedUntil: 20_000 }, now: 4_500 });
    expect(paused.kind).toBe('rate-limited');
    expect(paused.text).toBe('$(watch) Tab 16s');
    expect(status({ engine: { busy: false, error, pausedUntil: 20_000 }, now: 20_000 }).kind).toBe(
      'on',
    );
  });

  it('shows other failures quietly, with the message on hover', () => {
    for (const kind of ['network', 'timeout', 'provider_error', 'context_too_long'] as const) {
      const s = status({}, { kind, message: `failed: ${kind}` });
      expect(s.kind).toBe('error');
      expect(s.tooltip).toContain(`failed: ${kind}`);
      expect(s.opensProviders).toBe(false);
    }
  });

  it('turning completions off wins over every error', () => {
    expect(status({ enabled: false }, { kind: 'no_provider', message: 'x' }).kind).toBe('off');
    expect(status({ inlineSuggestEnabled: false }).kind).toBe('inline-suggest-off');
  });
});

describe('completion settings', () => {
  it('reads defaults and clamps numbers', () => {
    const s = readCompletionSettings(() => undefined);
    expect(s).toEqual({
      enabled: true,
      languages: {},
      debounceMs: 150,
      maxLines: 8,
      ignore: DEFAULT_IGNORE_GLOBS,
    });
    const values: Record<string, unknown> = {
      enabled: false,
      languages: { markdown: false, bad: 'yes' },
      debounceMs: 99_999,
      maxLines: 0,
      ignore: ['a/**', 3],
    };
    expect(readCompletionSettings((k) => values[k])).toEqual({
      enabled: false,
      languages: { markdown: false },
      debounceMs: 2_000,
      maxLines: 1,
      ignore: ['a/**'],
    });
  });

  it('enables a language unless it is turned off, and nothing when off globally', () => {
    const s = readCompletionSettings((k) => (k === 'languages' ? { markdown: false } : undefined));
    expect(enabledFor(s, 'typescript')).toBe(true);
    expect(enabledFor(s, 'markdown')).toBe(false);
    expect(enabledFor({ ...s, enabled: false }, 'typescript')).toBe(false);
  });
});

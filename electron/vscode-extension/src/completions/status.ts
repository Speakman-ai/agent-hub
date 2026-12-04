/**
 * The Tab completions status bar item: on, off, off for this language, or
 * why completions are paused. Errors only show here and on hover; there are
 * no popups while typing.
 */
import type { EngineState } from './engine.js';

export type CompletionStatusKind =
  | 'on'
  | 'busy'
  | 'off'
  | 'off-language'
  | 'inline-suggest-off'
  | 'no-provider'
  | 'bad-key'
  | 'rate-limited'
  | 'error';

export interface CompletionStatusInput {
  enabled: boolean;
  /** Null when no editor is focused. */
  languageId: string | null;
  languageEnabled: boolean;
  /** The user's editor.inlineSuggest.enabled. */
  inlineSuggestEnabled: boolean;
  engine: EngineState;
  now: number;
}

export interface CompletionStatus {
  kind: CompletionStatusKind;
  text: string;
  tooltip: string;
  /** Click opens Settings, AI providers instead of the menu. */
  opensProviders: boolean;
  warning: boolean;
}

const MENU_HINT = 'Click for Tab completion options.';

export function completionStatus(input: CompletionStatusInput): CompletionStatus {
  const e = input.engine;
  const status = (
    kind: CompletionStatusKind,
    text: string,
    tooltip: string,
    extra: Partial<Pick<CompletionStatus, 'opensProviders' | 'warning'>> = {},
  ): CompletionStatus => ({
    kind,
    text,
    tooltip,
    opensProviders: false,
    warning: false,
    ...extra,
  });

  if (!input.enabled) {
    return status('off', '$(circle-slash) Tab', `Tab completions are off. ${MENU_HINT}`);
  }
  if (input.languageId && !input.languageEnabled) {
    return status(
      'off-language',
      '$(circle-slash) Tab',
      `Tab completions are off for ${input.languageId}. ${MENU_HINT}`,
    );
  }
  if (!input.inlineSuggestEnabled) {
    return status(
      'inline-suggest-off',
      '$(warning) Tab',
      `Tab completions are on, but the editor's inline suggestions are off (editor.inlineSuggest.enabled), so none show. ${MENU_HINT}`,
      { warning: true },
    );
  }
  if (e.error?.kind === 'no_provider') {
    return status(
      'no-provider',
      '$(gear) Tab: set up',
      'No AI provider is set for completions. Click to add a key in Settings, AI providers.',
      { opensProviders: true, warning: true },
    );
  }
  if (e.error?.kind === 'bad_key' || e.error?.kind === 'no_access') {
    return status(
      'bad-key',
      '$(key) Tab: check key',
      `${e.error.message} Click to check the key in Settings, AI providers.`,
      { opensProviders: true, warning: true },
    );
  }
  if (e.error?.kind === 'rate_limited' && e.pausedUntil && e.pausedUntil > input.now) {
    const seconds = Math.ceil((e.pausedUntil - input.now) / 1000);
    return status(
      'rate-limited',
      `$(watch) Tab ${seconds}s`,
      `The provider is rate limiting completions; they resume in ${seconds}s. ${MENU_HINT}`,
      { warning: true },
    );
  }
  if (e.busy) return status('busy', '$(loading~spin) Tab', `Tab completions: asking the model.`);
  if (e.error && e.error.kind !== 'rate_limited') {
    return status(
      'error',
      '$(warning) Tab',
      `The last completion failed: ${e.error.message} Details are in the Agent Hub completions output. ${MENU_HINT}`,
    );
  }
  return status('on', '$(sparkle) Tab', `Tab completions are on. ${MENU_HINT}`);
}

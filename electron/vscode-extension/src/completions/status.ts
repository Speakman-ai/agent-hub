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
  | 'skipped'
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
  /** False when main says no provider is set up for completions; null before it answers. */
  providerReady?: boolean | null;
  /** Why completions skip the focused file, if they do. */
  skipped?: CompletionSkipShown | null;
}

/** Skip reasons the status bar explains; the rest (a selection, a read-only view) pass quickly. */
export type CompletionSkipShown =
  | 'git-ignored'
  | 'git-unknown'
  | 'git-pending'
  | 'ignore-list'
  | 'secret'
  | 'too-large';

export const SKIP_TEXT: Record<CompletionSkipShown, { tooltip: string; setting: string | null }> = {
  'git-ignored': {
    tooltip:
      'Tab completions are skipped for this file because git ignores it. Ignored files often hold local secrets. Click to change agentHub.ai.skipGitIgnored.',
    setting: 'agentHub.ai.skipGitIgnored',
  },
  'git-pending': {
    tooltip:
      'Tab completions are waiting for git to say whether it ignores this file, so nothing is sent yet. They start once git answers. Click to change agentHub.ai.skipGitIgnored.',
    setting: 'agentHub.ai.skipGitIgnored',
  },
  'git-unknown': {
    tooltip:
      'Tab completions are paused for this file because git could not say whether it ignores the file, so nothing is sent. They resume once git answers. Click to change agentHub.ai.skipGitIgnored.',
    setting: 'agentHub.ai.skipGitIgnored',
  },
  'ignore-list': {
    tooltip:
      'Tab completions are skipped for this file because it matches your ignore list. Click to edit agentHub.completions.ignore.',
    setting: 'agentHub.completions.ignore',
  },
  secret: {
    tooltip:
      'Tab completions are skipped for this file because it looks like it holds secrets (env files, keys, certificates, credentials). This cannot be turned off.',
    setting: null,
  },
  'too-large': {
    tooltip: 'Tab completions are skipped for this file because it is over 1 MB.',
    setting: null,
  },
};

export interface CompletionStatus {
  kind: CompletionStatusKind;
  text: string;
  tooltip: string;
  /** Click opens Settings, AI providers instead of the menu. */
  opensProviders: boolean;
  /** Click opens the editor setting with this id instead of the menu. */
  opensSetting?: string;
  warning: boolean;
}

const MENU_HINT = 'Click for Tab completion options.';

export function completionStatus(input: CompletionStatusInput): CompletionStatus {
  const e = input.engine;
  const status = (
    kind: CompletionStatusKind,
    text: string,
    tooltip: string,
    extra: Partial<Pick<CompletionStatus, 'opensProviders' | 'opensSetting' | 'warning'>> = {},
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
  if (input.providerReady === false || e.error?.kind === 'no_provider') {
    return status(
      'no-provider',
      '$(gear) Tab: set up',
      'No AI provider is set for completions. Click to add a key in Settings, AI providers.',
      { opensProviders: true, warning: true },
    );
  }
  if (input.skipped) {
    const skip = SKIP_TEXT[input.skipped];
    return status(
      'skipped',
      '$(eye-closed) Tab',
      skip.tooltip,
      skip.setting ? { opensSetting: skip.setting } : {},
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

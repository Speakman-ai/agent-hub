const ENGINE_DISPLAY: Record<string, string> = {
  'claude-code': 'Claude Code',
  'cursor-agent': 'Cursor Agent',
  'codex-cli': 'Codex',
  'gemini-cli': 'Gemini CLI',
  'muse-code': 'Muse Code',
};

const MODEL_KNOWN_LABELS: Record<string, string> = {
  'claude-opus-5-6': 'Opus 5.6',
  'claude-opus-5': 'Opus 5',
  'claude-fable-5-2': 'Fable 5.2',
  'claude-sonnet-5-6': 'Sonnet 5.6',
  // Retired from selection (superseded by Fable 5.2); labels retained for history.
  'claude-fable-5-1': 'Fable 5.1',
  'claude-fable-5': 'Fable 5',
  'claude-opus-4-8': 'Opus 4.8',
  'claude-opus-4-7': 'Opus 4.7',
  'claude-opus-4-6': 'Opus 4.6',
  'claude-sonnet-5': 'Sonnet 5',
  'claude-opus-5-5': 'Opus 5.5',
  'claude-sonnet-5-5': 'Sonnet 5.5',
  // Retired from selection; label retained for historical sessions.
  'claude-sonnet-4-6': 'Sonnet 4.6',
  'composer-2.5': 'Composer 2.5',
  // Retired from selection (rejected under ChatGPT OAuth); labels retained for
  // historical sessions.
  'gpt-5.3-codex': 'GPT-5.3 Codex',
  'gpt-5.6': 'GPT-5.6',
  'codex-default': 'Codex default',
  'gpt-6.3-astra': 'GPT-6.3 Astra',
  'gpt-6.2-astra': 'GPT-6.2 Astra',
  'gpt-6-astra': 'GPT-6 Astra',
  'gpt-6.2-sol': 'GPT-6.2 Sol',
  'gpt-6.1-sol': 'GPT-6.1 Sol',
  'gpt-6.1-terra': 'GPT-6.1 Terra',
  'gpt-6-sol': 'GPT-6 Sol',
  'gpt-6-luna': 'GPT-6 Luna',
  'gpt-5.6-sol': 'GPT-5.6 Sol',
  'gpt-5.6-terra': 'GPT-5.6 Terra',
  'gpt-5.6-luna': 'GPT-5.6 Luna',
  'gpt-5.5': 'GPT-5.5',
  'gpt-5.4': 'GPT-5.4',
  'gpt-5.4-mini': 'GPT-5.4 Mini',
  'gpt-5.2': 'GPT-5.2',
  'grok-4.7-high': 'Grok 4.7',
  'grok-4.7-high-fast': 'Grok 4.7 Fast',
  'grok-4.7': 'Grok 4.7',
  'muse-spark-1.3': 'Muse Spark 1.3',
  'muse-spark-1.2': 'Muse Spark 1.2',
  'muse-spark-1.1': 'Muse Spark 1.1',
  'grok-4.7-build-fast': 'Grok 4.7 Fast',
  'grok-build': 'Grok Build',
  'grok-composer-2.5-fast': 'Composer 2.5 Fast',
  'grok-build-0.1': 'Grok Build',
};

function trimmed(v: unknown): string {
  if (v == null) return '';
  return String(v).trim();
}

export function modelPrimaryLabel(modelId: string | null | undefined): string {
  const id = trimmed(modelId);
  if (!id) return '';
  if (MODEL_KNOWN_LABELS[id]) return MODEL_KNOWN_LABELS[id];
  return id.replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

export function formatSystemBannerModelLine({
  streamModel,
  sessionModel,
  sessionEngine,
}: {
  streamModel?: string | null;
  sessionModel?: string | null;
  sessionEngine?: string | null;
}): string {
  const fromStream = modelPrimaryLabel(streamModel);
  if (fromStream) return fromStream;
  const fromSession = modelPrimaryLabel(sessionModel);
  if (fromSession) return fromSession;
  const engName = sessionEngine && ENGINE_DISPLAY[sessionEngine];
  if (engName) return `${engName} · session default`;
  return 'Model not reported · use the engine & model picker';
}

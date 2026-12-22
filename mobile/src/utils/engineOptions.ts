// Shared engine-picker constants for the mobile app.
//
// Lives in utils/ (not inside a component) so the invariants — which engines
// are exposed, which models each engine allows, and what the default model is
// per engine — can be asserted by plain Vitest tests without needing a React
// Native renderer. TopBar.js and AppContext.js both import from here so the
// UI and the engine-change handler stay in sync automatically.
export const ENGINE_OPTIONS = [
  { id: 'claude-code', label: 'Claude Code', color: '#8B5CF6' },
  { id: 'cursor-agent', label: 'Cursor Agent', color: '#10B981' },
  { id: 'codex-cli', label: 'Codex', color: '#10A37F' },
  { id: 'grok-cli', label: 'Grok', color: '#1D9BF0' },
  { id: 'muse-code', label: 'Muse', color: '#0866FF' },
];
export const ENGINE_MODELS: Record<string, any> = {
  'claude-code': [
    { id: 'claude-opus-5-6', label: 'Opus 5.6', short: 'Opus 5.6' },
    { id: 'claude-fable-5-2', label: 'Fable 5.2', short: 'Fable' },
    { id: 'claude-sonnet-5-6', label: 'Sonnet 5.6', short: 'Sonnet 5.6' },
  ],
  'cursor-agent': [
    { id: 'grok-4.7-high', label: 'Grok 4.7', short: 'Grok 4.7' },
    { id: 'grok-4.7-high-fast', label: 'Grok 4.7 Fast', short: '4.7 Fast' },
    { id: 'cursor-grok-4.6-high', label: 'Cursor Grok 4.6', short: 'Grok 4.6' },
    { id: 'composer-2.5', label: 'Composer 2.5', short: 'Composer 2.5' },
    { id: 'cursor-grok-4.5-high', label: 'Cursor Grok 4.5', short: 'Grok 4.5' },
  ],
  // Codex: only models accepted under ChatGPT OAuth. Every gpt-5.x id is
  // rejected with HTTP 400 by the ChatGPT backend. The gpt-6.1 / gpt-6.2
  // family is capability-gated by the server. This is only the offline
  // fallback; the live list comes from GET /api/config/models.
  'codex-cli': [
    { id: 'gpt-6-astra', label: 'GPT-6 Astra', short: 'Astra' },
    { id: 'gpt-6-sol', label: 'GPT-6 Sol', short: '6 Sol' },
    { id: 'gpt-6-luna', label: 'GPT-6 Luna', short: '6 Luna' },
  ],
  // Grok Build CLI — xAI. Keep in sync with server/config.ts →
  // engineValidModels['grok-cli'].
  'grok-cli': [
    { id: 'grok-4.7', label: 'Grok 4.7', short: '4.7' },
    { id: 'grok-4.7-build-fast', label: 'Grok 4.7 Fast', short: '4.7 Fast' },
    { id: 'grok-4.6', label: 'Grok 4.6', short: '4.6' },
    { id: 'grok-4.5', label: 'Grok 4.5', short: '4.5' },
    { id: 'grok-build', label: 'Grok Build', short: 'Build' },
    { id: 'grok-composer-2.5-fast', label: 'Composer 2.5 Fast', short: 'Composer' },
  ],
  // Meta Muse Code. Keep in sync with server/muse-cli.ts → MUSE_MODELS.
  'muse-code': [
    { id: 'muse-spark-1.3', label: 'Muse Spark 1.3', short: 'Spark 1.3' },
    { id: 'muse-spark-1.2', label: 'Muse Spark 1.2', short: 'Spark 1.2' },
    { id: 'muse-spark-1.1', label: 'Muse Spark 1.1', short: 'Spark 1.1' },
  ],
};
export const ENGINE_DEFAULT_MODELS: Record<string, any> = {
  'claude-code': 'claude-opus-5-6',
  'cursor-agent': 'grok-4.7-high',
  'codex-cli': 'gpt-6-astra',
  'grok-cli': 'grok-4.7',
  'muse-code': 'muse-spark-1.3',
};
// Display labels for models that are no longer selectable but may still appear
// on historical sessions/crons. Kept OUT of ENGINE_MODELS so the picker never
// offers a retired model (the server allowlist rejects it), while modelDisplay
// still renders a clean label instead of a title-cased id. Mirrors the web
// client's split between MODEL_LABELS (display) and fallbackModelsForEngine
// (selectable) in client/src/components/TopBar.tsx.
export const HISTORICAL_MODEL_LABELS: Record<string, { label: string; short: string }> = {
  'claude-opus-5-5': { label: 'Opus 5.5', short: 'Opus 5.5' },
  'claude-sonnet-5-5': { label: 'Sonnet 5.5', short: 'Sonnet 5.5' },
  'claude-sonnet-5': { label: 'Sonnet 5', short: 'Sonnet 5' },
  'claude-sonnet-4-6': { label: 'Sonnet 4.6', short: 'Sonnet 4.6' },
  'claude-opus-5': { label: 'Opus 5', short: 'Opus' },
  'claude-opus-4-8': { label: 'Opus 4.8', short: 'Opus 4.8' },
  'claude-opus-4-7': { label: 'Opus 4.7', short: 'Opus 4.7' },
  'claude-opus-4-6': { label: 'Opus 4.6', short: 'Opus 4.6' },
  // Superseded by claude-fable-5-2 (Fable 5.2); labels retained for history.
  'claude-fable-5-1': { label: 'Fable 5.1', short: 'Fable' },
  'claude-fable-5': { label: 'Fable 5', short: 'Fable' },
  // Offered when the account's Codex models cache lists no known model.
  'codex-default': { label: 'Codex default', short: 'Default' },
  // Capability-gated: absent from the offline fallback list, but the server
  // can advertise them, so keep labels.
  'gpt-6.3-astra': { label: 'GPT-6.3 Astra', short: '6.3 Astra' },
  'gpt-6.2-astra': { label: 'GPT-6.2 Astra', short: '6.2 Astra' },
  'gpt-6.2-sol': { label: 'GPT-6.2 Sol', short: '6.2 Sol' },
  'gpt-6.1-sol': { label: 'GPT-6.1 Sol', short: '6.1 Sol' },
  'gpt-6.1-terra': { label: 'GPT-6.1 Terra', short: '6.1 Terra' },
  // Retired from selection (rejected under ChatGPT OAuth).
  'gpt-5.3-codex': { label: 'GPT-5.3 Codex', short: '5.3 Codex' },
  'gpt-5.6': { label: 'GPT-5.6', short: '5.6' },
  'gpt-5.6-sol': { label: 'GPT-5.6 Sol', short: '5.6 Sol' },
  'gpt-5.6-terra': { label: 'GPT-5.6 Terra', short: '5.6 Terra' },
  'gpt-5.6-luna': { label: 'GPT-5.6 Luna', short: '5.6 Luna' },
  'gpt-5.5': { label: 'GPT-5.5', short: '5.5' },
  'gpt-5.4': { label: 'GPT-5.4', short: '5.4' },
  'gpt-5.4-mini': { label: 'GPT-5.4 Mini', short: '5.4 Mini' },
  'gpt-5.2': { label: 'GPT-5.2', short: '5.2' },
};
export function modelDisplay(id: any) {
  const known = Object.values(ENGINE_MODELS)
    .flat()
    .find((m: any) => m.id === id);
  if (known) return known;
  const historical = HISTORICAL_MODEL_LABELS[id];
  if (historical) return { id, ...historical };
  const label = String(id || '')
    .replace(/-/g, ' ')
    .replace(/\b\w/g, (c: any) => c.toUpperCase());
  return { id, label: label || 'Unknown model', short: label || 'Unknown' };
}
// A session keeps running on its stored model even after that id is removed
// from the picker, so label it by the real model instead of the first option.
export function currentModelDisplay(engineModels: any[], sessionModel: any) {
  return (
    engineModels.find((m: any) => m.id === sessionModel) ||
    (sessionModel ? modelDisplay(sessionModel) : engineModels[0]) ||
    modelDisplay('unknown-model')
  );
}
export function engineOptionsFromConfig(modelConfig: any) {
  if (!modelConfig?.engineValidModels) return ENGINE_OPTIONS;
  const filtered = ENGINE_OPTIONS.filter(
    (opt: any) => (modelConfig.engineValidModels[opt.id]?.length ?? 0) > 0,
  );
  return filtered.length > 0 ? filtered : ENGINE_OPTIONS;
}
export function modelsForEngine(engine: any, modelConfig: any) {
  const ids = modelConfig?.engineValidModels?.[engine];
  if (Array.isArray(ids)) return ids.map((id: any) => modelDisplay(id));
  return (ENGINE_MODELS[engine] || ENGINE_MODELS['claude-code']).map((m: any) => ({ ...m }));
}

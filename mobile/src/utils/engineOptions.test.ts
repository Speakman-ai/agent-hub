// @ts-nocheck
import { describe, it, expect } from 'vitest';
import {
  ENGINE_OPTIONS,
  ENGINE_MODELS,
  ENGINE_DEFAULT_MODELS,
  modelDisplay,
  modelsForEngine,
  currentModelDisplay,
} from './engineOptions';
describe('mobile engine picker constants', () => {
  it('exposes claude-code, cursor-agent, codex-cli, grok-cli, and muse-code as engine options', () => {
    const ids = ENGINE_OPTIONS.map((e: any) => e.id);
    expect(ids).toEqual(['claude-code', 'cursor-agent', 'codex-cli', 'grok-cli', 'muse-code']);
  });
  it('mirrors the server Muse model list and defaults to the newest Spark', () => {
    expect(ENGINE_DEFAULT_MODELS['muse-code']).toBe('muse-spark-1.3');
    expect(ENGINE_MODELS['muse-code'].map((m: any) => m.id)).toEqual([
      'muse-spark-1.3',
      'muse-spark-1.2',
      'muse-spark-1.1',
    ]);
  });
  it('defaults grok-cli to grok-4.7 and lists it first', () => {
    expect(ENGINE_DEFAULT_MODELS['grok-cli']).toBe('grok-4.7');
    const allowed = ENGINE_MODELS['grok-cli'].map((m: any) => m.id);
    expect(allowed[0]).toBe('grok-4.7');
    expect(allowed).toContain('grok-4.7-build-fast');
    expect(allowed).toContain('grok-4.6');
    expect(allowed).toContain('grok-4.5');
    expect(allowed).toContain('grok-build');
    expect(allowed).toContain('grok-composer-2.5-fast');
  });
  it('does not list gemini-cli as an engine option', () => {
    const ids = ENGINE_OPTIONS.map((e: any) => e.id);
    expect(ids).not.toContain('gemini-cli');
  });
  it.each([
    ['gpt-6-sol', 'GPT-6 Sol', '6 Sol'],
    ['gpt-6-luna', 'GPT-6 Luna', '6 Luna'],
  ])('labels advertised %s and respects the server model list', (id, label, short) => {
    expect(modelsForEngine('codex-cli', { engineValidModels: { 'codex-cli': [id] } })).toEqual([
      { id, label, short },
    ]);
    expect(
      modelsForEngine('codex-cli', { engineValidModels: { 'codex-cli': ['gpt-6-astra'] } }).map(
        (m) => m.id,
      ),
    ).not.toContain(id);
  });

  it('lists codex-cli with the "Codex" label', () => {
    const codex = ENGINE_OPTIONS.find((e: any) => e.id === 'codex-cli');
    expect(codex).toBeTruthy();
    expect(codex.label).toBe('Codex');
  });
  it('defaults codex-cli to gpt-6-astra', () => {
    expect(ENGINE_DEFAULT_MODELS['codex-cli']).toBe('gpt-6-astra');
    const allowed = ENGINE_MODELS['codex-cli'].map((m: any) => m.id);
    expect(allowed).toContain('gpt-6-astra');
    // The bare gpt-5.6 id and deprecated gpt-5.3-codex must not be selectable.
    expect(allowed).not.toContain('gpt-5.6');
    expect(allowed).not.toContain('gpt-5.3-codex');
  });
  it('exposes only Codex models accepted under ChatGPT OAuth', () => {
    // Regression: prior allowlist included gpt-5, gpt-5-mini, gpt-5-codex,
    // gpt-5.2-codex, and gpt-5.1-codex-max — ALL of which the Codex backend
    // rejects with HTTP 400 when auth_mode=chatgpt. Keep this list aligned
    // with server/config.ts → engineValidModels['codex-cli'] and with the
    // ChatGPT allowlist in server/codex-auth.ts.
    const models = ENGINE_MODELS['codex-cli'].map((m: any) => m.id);
    expect(models).toEqual(['gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna']);
    expect(models.filter((id: string) => id.startsWith('gpt-5'))).toEqual([]);
    expect(models).not.toContain('gpt-5');
    expect(models).not.toContain('gpt-5-mini');
    expect(models).not.toContain('gpt-5-codex');
    expect(models).not.toContain('gpt-5.2-codex');
    expect(models).not.toContain('gpt-5.1-codex-max');
  });
  it('exposes claude-opus-5-6 first for claude-code with an Opus 5.6 label', () => {
    // Regression: Claude Opus 5.6 (claude-opus-5-6) is the flagship Claude Code
    // model and the default. It must appear first in the mobile picker and
    // stay aligned with server/config.ts and client TopBar.tsx.
    const models = ENGINE_MODELS['claude-code'];
    const ids = models.map((m: any) => m.id);
    expect(ids).toContain('claude-opus-5-6');
    expect(ids[0]).toBe('claude-opus-5-6');
    const opus5 = models.find((m: any) => m.id === 'claude-opus-5-6');
    expect(opus5.label).toBe('Opus 5.6');
    expect(opus5.short).toBe('Opus 5.6');
    expect(ENGINE_DEFAULT_MODELS['claude-code']).toBe('claude-opus-5-6');
  });
  it('exposes claude-fable-5-2 for claude-code with a Fable 5.2 label and drops retired Fable ids', () => {
    const models = ENGINE_MODELS['claude-code'];
    const ids = models.map((m: any) => m.id);
    expect(ids).toContain('claude-fable-5-2');
    expect(ids).not.toContain('claude-fable-5-1');
    expect(ids).not.toContain('claude-fable-5');
    const fable = models.find((m: any) => m.id === 'claude-fable-5-2');
    expect(fable.label).toBe('Fable 5.2');
    expect(fable.short).toBe('Fable');
  });
  it('renders a clean historical label for the retired claude-fable-5-1', () => {
    expect(modelDisplay('claude-fable-5-1').label).toBe('Fable 5.1');
  });

  it('renders a clean historical label for the retired claude-fable-5', () => {
    const out = modelDisplay('claude-fable-5');
    expect(out.label).toBe('Fable 5');
    expect(out.short).toBe('Fable');
  });
  it('exposes claude-sonnet-5-6 as the selectable Sonnet and drops retired Sonnet/Opus ids', () => {
    // The server allowlist no longer accepts these ids, so the picker must not
    // offer them. Labels stay available for historical sessions.
    const ids = ENGINE_MODELS['claude-code'].map((m: any) => m.id);
    expect(ids).toContain('claude-sonnet-5-6');
    for (const retired of [
      'claude-opus-5-5',
      'claude-sonnet-5-5',
      'claude-sonnet-5',
      'claude-sonnet-4-6',
      'claude-opus-5',
      'claude-opus-4-8',
      'claude-opus-4-7',
      'claude-opus-4-6',
    ]) {
      expect(ids).not.toContain(retired);
      expect(modelDisplay(retired).label).not.toMatch(/^Claude /);
    }
    const sonnet = ENGINE_MODELS['claude-code'].find((m: any) => m.id === 'claude-sonnet-5-6');
    expect(sonnet.label).toBe('Sonnet 5.6');
    expect(modelDisplay('claude-opus-4-8').label).toBe('Opus 4.8');
  });
  it('still labels the retired claude-sonnet-4-6 cleanly for historical sessions', () => {
    // The historical label lives in HISTORICAL_MODEL_LABELS (display metadata),
    // not in the selectable ENGINE_MODELS array, so old sessions/crons render
    // "Sonnet 4.6" instead of a title-cased id.
    const d = modelDisplay('claude-sonnet-4-6');
    expect(d.label).toBe('Sonnet 4.6');
    expect(d.short).toBe('Sonnet 4.6');
  });
  it('exposes Grok 4.7 and Fast alongside existing Cursor models', () => {
    const models = ENGINE_MODELS['cursor-agent'].map((m: any) => m.id);
    expect(models).toEqual([
      'grok-4.7-high',
      'grok-4.7-high-fast',
      'cursor-grok-4.6-high',
      'composer-2.5',
      'cursor-grok-4.5-high',
    ]);
    expect(modelDisplay('grok-4.7-high').label).toBe('Grok 4.7');
    expect(modelDisplay('grok-4.7-high-fast').label).toBe('Grok 4.7 Fast');
    expect(modelDisplay('grok-4.7').label).toBe('Grok 4.7');
    expect(modelDisplay('grok-4.7-build-fast').label).toBe('Grok 4.7 Fast');
    const grok = ENGINE_MODELS['cursor-agent'].find((m: any) => m.id === 'cursor-grok-4.5-high');
    expect(grok.label).toBe('Cursor Grok 4.5');
    expect(grok.short).toBe('Grok 4.5');
    const grok46 = ENGINE_MODELS['cursor-agent'].find((m: any) => m.id === 'cursor-grok-4.6-high');
    expect(grok46.label).toBe('Cursor Grok 4.6');
    expect(grok46.short).toBe('Grok 4.6');
  });
  it('defaults cursor-agent to grok-4.7-high (matches the TopBar list)', () => {
    // Regression: mobile's ENGINE_DEFAULT_MODELS previously set
    // cursor-agent → gpt-5.3-codex-high while TopBar only exposed composer-2.5,
    // causing the stored model to diverge from the displayed label on the
    // first engine switch. Keep the default aligned with the model list.
    expect(ENGINE_DEFAULT_MODELS['cursor-agent']).toBe('grok-4.7-high');
    const allowed = ENGINE_MODELS['cursor-agent'].map((m: any) => m.id);
    expect(allowed).toContain(ENGINE_DEFAULT_MODELS['cursor-agent']);
  });
  it('default model for every engine is present in its model list', () => {
    for (const engine of ENGINE_OPTIONS.map((e: any) => e.id)) {
      const allowed = (ENGINE_MODELS[engine] || []).map((m: any) => m.id);
      const def = ENGINE_DEFAULT_MODELS[engine];
      expect(
        allowed.includes(def),
        `default "${def}" for engine "${engine}" must be in ENGINE_MODELS`,
      ).toBe(true);
    }
  });
  it('labels a session on a retired model by its real model, not the first option', () => {
    const models = modelsForEngine('claude-code', undefined);
    expect(models.map((m: any) => m.id)).not.toContain('claude-opus-4-8');
    expect(currentModelDisplay(models, 'claude-opus-4-8').label).toBe('Opus 4.8');
    expect(currentModelDisplay(models, 'claude-sonnet-5-6').label).toBe('Sonnet 5.6');
    expect(currentModelDisplay(models, '').id).toBe(models[0].id);
  });
});

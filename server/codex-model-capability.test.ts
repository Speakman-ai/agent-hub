import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, utimesSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  CODEX_CAPABILITY_MODELS,
  CODEX_DEFAULT_MODEL,
  readCodexModelsCache,
  advertisedCapabilityModels,
  resolveSelectableCodexModels,
  codexHomeFromEnv,
  __resetCodexModelsCacheMemo,
} from './codex-model-capability.js';
import { CODEX_AUTO_MODEL } from './codex-auth.js';

// Mirrors config: the static codex list is the known gated ids, plus one
// ungated id to cover the pass-through branch.
const KNOWN = [
  'gpt-6.3-astra',
  'gpt-6.2-astra',
  'gpt-6.2-sol',
  'gpt-6.1-sol',
  'gpt-6.1-terra',
  'gpt-6-astra',
  'gpt-6-sol',
  'gpt-6-luna',
];
const BASELINE = ['gpt-ungated'];

function writeCache(home: string, models: string[], clientVersion = '0.144.0'): string {
  mkdirSync(home, { recursive: true });
  const path = join(home, 'models_cache.json');
  writeFileSync(
    path,
    JSON.stringify({
      fetched_at: '2026-07-13T00:00:00Z',
      etag: 'abc',
      client_version: clientVersion,
      models: models.map((slug) => ({ slug, display_name: slug })),
    }),
  );
  return path;
}

describe('codex-model-capability', () => {
  let dir: string;

  beforeEach(() => {
    __resetCodexModelsCacheMemo();
    dir = mkdtempSync(join(tmpdir(), 'codex-cap-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    __resetCodexModelsCacheMemo();
  });

  describe('readCodexModelsCache', () => {
    it('parses client_version and model slugs', () => {
      const home = join(dir, 'home1');
      writeCache(home, ['gpt-5.6-sol', 'gpt-5.5'], '0.144.0');
      const cache = readCodexModelsCache(home);
      expect(cache).not.toBeNull();
      expect(cache!.clientVersion).toBe('0.144.0');
      expect(cache!.modelSlugs.has('gpt-5.6-sol')).toBe(true);
      expect(cache!.modelSlugs.has('gpt-5.5')).toBe(true);
      expect(cache!.modelSlugs.has('gpt-5.6-luna')).toBe(false);
    });

    it('returns null for a missing cache', () => {
      expect(readCodexModelsCache(join(dir, 'nope'))).toBeNull();
    });

    it('returns null for malformed JSON (never throws)', () => {
      const home = join(dir, 'bad');
      mkdirSync(home, { recursive: true });
      writeFileSync(join(home, 'models_cache.json'), '{not valid json');
      expect(readCodexModelsCache(home)).toBeNull();
    });

    it('tolerates a cache with no models array', () => {
      const home = join(dir, 'empty');
      mkdirSync(home, { recursive: true });
      writeFileSync(join(home, 'models_cache.json'), JSON.stringify({ client_version: '0.142.0' }));
      const cache = readCodexModelsCache(home);
      expect(cache).not.toBeNull();
      expect(cache!.clientVersion).toBe('0.142.0');
      expect(cache!.modelSlugs.size).toBe(0);
    });

    it('re-reads when the file mtime changes (memo invalidation)', () => {
      const home = join(dir, 'memo');
      writeCache(home, ['gpt-5.5'], '0.142.0');
      expect(readCodexModelsCache(home)!.modelSlugs.has('gpt-5.6-sol')).toBe(false);

      // Rewrite with a newer mtime and gpt-5.6-sol present.
      writeCache(home, ['gpt-5.6-sol', 'gpt-5.5'], '0.144.0');
      const future = new Date(Date.now() + 5000);
      utimesSync(join(home, 'models_cache.json'), future, future);
      expect(readCodexModelsCache(home)!.modelSlugs.has('gpt-5.6-sol')).toBe(true);
    });
  });

  describe('advertisedCapabilityModels', () => {
    it('returns [] for a null cache', () => {
      expect(advertisedCapabilityModels(null)).toEqual([]);
    });

    it('returns only advertised gated models, in canonical order', () => {
      const home = join(dir, 'adv');
      // Advertised out of order + includes non-gated slugs.
      writeCache(home, ['gpt-6.1-terra', 'gpt-6-sol', 'gpt-6.2-astra', 'gpt-5.6-sol']);
      const out = advertisedCapabilityModels(readCodexModelsCache(home));
      expect(out).toEqual(['gpt-6.2-astra', 'gpt-6.1-terra', 'gpt-6-sol']);
    });
  });

  describe('resolveSelectableCodexModels', () => {
    it('returns the ungated baseline only when cache is null', () => {
      expect(resolveSelectableCodexModels(BASELINE, null)).toEqual(BASELINE);
    });

    it('offers only "let Codex pick" when no model is verified', () => {
      // An empty list reads as "not authenticated" to clients, which then move
      // Codex sessions to another engine.
      expect(resolveSelectableCodexModels(KNOWN, null)).toEqual([CODEX_AUTO_MODEL]);
      const home = join(dir, 'none');
      writeCache(home, ['gpt-5.6-sol'], '0.156.1');
      expect(resolveSelectableCodexModels(KNOWN, readCodexModelsCache(home))).toEqual([
        CODEX_AUTO_MODEL,
      ]);
    });

    it('drops "let Codex pick" once a model is verified', () => {
      const home = join(dir, 'some');
      writeCache(home, ['gpt-6-sol'], '0.156.1');
      expect(
        resolveSelectableCodexModels([...KNOWN, CODEX_AUTO_MODEL], readCodexModelsCache(home)),
      ).toEqual(['gpt-6-sol']);
    });

    it('offers only the gpt-6 tiers a 0.156.1 host advertises', () => {
      const home = join(dir, 'old');
      writeCache(home, ['gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-sol'], '0.156.1');
      expect(resolveSelectableCodexModels(KNOWN, readCodexModelsCache(home))).toEqual([
        'gpt-6-astra',
        'gpt-6-sol',
        'gpt-6-luna',
      ]);
    });

    it('never offers a known gated id the account cache omits', () => {
      // Workspace admins can disable a tier; the static known-ids list must
      // not bring it back.
      const home = join(dir, 'ws');
      writeCache(home, ['gpt-6-astra', 'gpt-6-sol'], '0.156.1');
      const out = resolveSelectableCodexModels(KNOWN, readCodexModelsCache(home));
      expect(out).toEqual(['gpt-6-astra', 'gpt-6-sol']);
      expect(out).not.toContain('gpt-6-luna');
    });

    it('leads with GPT-6.3 Astra when the CLI advertises it', () => {
      const home = join(dir, 'astra');
      writeCache(home, ['gpt-6.2-astra', 'gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6-astra'], '0.174.0');
      const out = resolveSelectableCodexModels(BASELINE, readCodexModelsCache(home));
      expect(out[0]).toBe(CODEX_DEFAULT_MODEL);
      expect(out).toEqual([
        'gpt-6.3-astra',
        'gpt-6.2-astra',
        'gpt-6.2-sol',
        'gpt-6-astra',
        ...BASELINE,
      ]);
    });

    it('leads with GPT-6.2 Astra on a CLI that predates GPT-6.3 Astra', () => {
      const home = join(dir, 'astra-6.2');
      writeCache(home, ['gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6-astra'], '0.174.0');
      const out = resolveSelectableCodexModels(BASELINE, readCodexModelsCache(home));
      expect(out).toEqual(['gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6-astra', ...BASELINE]);
    });

    it('offers advertised tiers in canonical order', () => {
      const home = join(dir, 'all');
      writeCache(home, ['gpt-6.1-terra', 'gpt-6.1-sol', 'gpt-6.2-sol', 'gpt-6.2-astra'], '0.174.0');
      expect(resolveSelectableCodexModels(BASELINE, readCodexModelsCache(home))).toEqual([
        'gpt-6.2-astra',
        'gpt-6.2-sol',
        'gpt-6.1-sol',
        'gpt-6.1-terra',
        ...BASELINE,
      ]);
    });

    it.each(['gpt-6.2-sol', 'gpt-6.1-terra'])('only exposes %s when advertised', (model) => {
      const home = join(dir, model);
      writeCache(home, [model], '0.174.0');
      expect(resolveSelectableCodexModels(BASELINE, readCodexModelsCache(home))).toEqual([
        model,
        ...BASELINE,
      ]);
    });

    it('de-duplicates a gated model that also appears in the baseline', () => {
      const home = join(dir, 'dup');
      writeCache(home, ['gpt-6.2-sol']);
      const out = resolveSelectableCodexModels(
        ['gpt-6.2-sol', 'gpt-ungated'],
        readCodexModelsCache(home),
      );
      expect(out).toEqual(['gpt-6.2-sol', 'gpt-ungated']);
    });
  });

  describe('codexHomeFromEnv', () => {
    it('prefers CODEX_HOME', () => {
      expect(codexHomeFromEnv({ CODEX_HOME: '/x/codex', HOME: '/home/u' })).toBe('/x/codex');
    });

    it('falls back to HOME/.codex', () => {
      expect(codexHomeFromEnv({ HOME: '/home/u' })).toBe(join('/home/u', '.codex'));
    });
  });

  it('gates every current Codex model, newest first', () => {
    expect(CODEX_CAPABILITY_MODELS).toEqual(KNOWN);
    for (const retired of ['gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-5.6']) {
      expect(CODEX_CAPABILITY_MODELS).not.toContain(retired);
    }
  });

  it('CODEX_DEFAULT_MODEL is GPT-6.3 Astra, the newest capability-gated model', () => {
    expect(CODEX_DEFAULT_MODEL).toBe('gpt-6.3-astra');
    // The default must stay the head of the picker list: capability resolution
    // prepends advertised gated models newest-first, so a default further down
    // would leave the picker's top entry disagreeing with the default.
    expect(CODEX_DEFAULT_MODEL).toBe(CODEX_CAPABILITY_MODELS[0]);
    const allAdvertised = {
      clientVersion: '0.174.0',
      modelSlugs: new Set(CODEX_CAPABILITY_MODELS),
      path: '/tmp/models_cache.json',
    };
    expect(resolveSelectableCodexModels(BASELINE, allAdvertised)[0]).toBe(CODEX_DEFAULT_MODEL);
  });
});

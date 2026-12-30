import { describe, it, expect } from 'vitest';
import { buildAuthenticatedModelConfig } from './model-config-auth.js';
import { CODEX_AUTO_MODEL } from './codex-auth.js';
import { CODEX_CAPABILITY_MODELS, resolveSelectableCodexModels } from './codex-model-capability.js';
import type { AppConfig } from './types.js';

function makeConfig(): AppConfig {
  return {
    port: 3051,
    albIdleTimeoutSeconds: 300,
    host: '0.0.0.0',
    claudeBin: '/usr/local/bin/claude',
    cursorBin: '/usr/local/bin/agent',
    geminiBin: '/usr/local/bin/gemini',
    codexBin: '/usr/local/bin/codex',
    grokBin: '/usr/local/bin/grok',
    museBin: '/usr/local/bin/muse',
    gitleaksBin: '/usr/local/bin/gitleaks',
    opengrepBin: '/usr/local/bin/opengrep',
    trivyBin: '/usr/local/bin/trivy',
    zizmorBin: '/usr/local/bin/zizmor',
    trivyCacheDir: '/opt/trivy-cache',
    defaultCwd: '/tmp',
    dataDir: '/tmp',
    uploadsDir: '/tmp/uploads',
    legacyUploadsDir: null,
    projectsDir: '/tmp/projects',
    defaultModel: 'claude-opus-4-8',
    engineDefaultModels: {
      'claude-code': 'claude-opus-4-8',
      'cursor-agent': 'composer-2.5',
      'gemini-cli': 'gemini-2.5-pro',
      'codex-cli': 'gpt-5.3-codex',
    },
    engineModeDefaultModels: {},
    engineValidModels: {
      'claude-code': ['claude-opus-4-8', 'claude-sonnet-4-6'],
      'cursor-agent': ['composer-2.5'],
      'gemini-cli': ['gemini-2.5-pro'],
      'codex-cli': ['gpt-5.3-codex'],
    },
    defaultTimeoutMs: 1000,
    docsTimeoutMs: 1000,
    slackTimeoutMs: 1000,
    multiAgentTurnTimeoutMs: 1000,
    schedulerTimezone: 'UTC',
    scheduledJobsViaQueue: true,
    scheduledJobsConcurrency: 10,
    desktopHeldTurnTtlMinutes: 240,
    publicUrl: null,
    defaultReviewer: null,
    personalOAuth: null,
    githubApp: null,
    googleOAuth: null,
    apiKey: null,
    openaiApiKey: null,
    geminiApiKey: null,
    embeddingProvider: 'auto',
    xaiApiKey: null,
    transcriptionProvider: 'openai',
    smtp: {
      enabled: false,
      host: '',
      port: 587,
      tlsMode: 'starttls',
      username: null,
      password: null,
      from: '',
    },
    emailLogoEnabled: true,
    codexProfile: null,
    commitRedactions: null,
    productionPoolEnabled: false,
    productionPoolMaxHosts: null,
    productionHostUsdPerHour: 0.21,
    productionDatabaseUsdPerHour: 0.15,
    productionCostProjectId: null,
    codexDangerBypass: true,
    sessionVerifyGate: false,
    cursorSandboxBypass: true,
    cardDoneOnPush: true,
    slackWebhookUrl: null,
    browserMaxConcurrentContexts: 3,
    browserIdleTimeoutMs: 300_000,
    browserAllowDownloads: false,
    browserAllowPrivateNetwork: false,
    browserBlockAdsTrackers: true,
    artifactsBucket: null,
    artifactsBucketRegion: null,
    replayRetentionDays: 0,
    qaVideoRetentionDays: 0,
    replayMaskAllEnforced: true,
    skillLessonDedupThreshold: 0.8,
    previewSubdomainBase: null,
    dbInstrumentation: { enabled: false, slowThresholdMs: 10, logSlow: true },
    dbReaderPool: { size: 2, queryTimeoutMs: 30_000, maxQueueDepth: 1_000, busyTimeoutMs: 5_000 },
    get allValidModels() {
      return Object.values(this.engineValidModels).flat();
    },
  };
}

describe('buildAuthenticatedModelConfig', () => {
  it('returns empty model lists/defaults for unauthenticated engines', () => {
    const out = buildAuthenticatedModelConfig(makeConfig(), {
      'claude-code': true,
      'cursor-agent': false,
      'gemini-cli': false,
      'codex-cli': true,
      'grok-cli': false,
      'muse-code': false,
    });

    expect(out.engineValidModels['claude-code']).toEqual(['claude-opus-4-8', 'claude-sonnet-4-6']);
    expect(out.engineValidModels['codex-cli']).toEqual(['gpt-5.3-codex']);
    expect(out.engineValidModels['cursor-agent']).toEqual([]);
    // gemini-cli is RAG-only — never advertised as a selectable engine, so it
    // is omitted from the maps entirely (not an empty list).
    expect(out.engineValidModels['gemini-cli']).toBeUndefined();
    expect(out.engineDefaultModels['cursor-agent']).toBe('');
    expect(out.engineDefaultModels['gemini-cli']).toBeUndefined();
    expect(out.engineDefaultModels['claude-code']).toBe('claude-opus-4-8');
    expect(out.defaultModel).toBe('claude-opus-4-8');
  });

  it('never advertises the RAG-only gemini-cli engine, even when authenticated', () => {
    // A host with a Gemini RAG key makes gemini-cli "authenticated". It must
    // still be filtered out of the picker feed so it can't be selected as an
    // interactive engine (the CLI free tier is `limit: 0` and hard-429s).
    const out = buildAuthenticatedModelConfig(makeConfig(), {
      'claude-code': true,
      'cursor-agent': true,
      'gemini-cli': true,
      'codex-cli': true,
      'grok-cli': true,
      'muse-code': false,
    });

    expect(out.engineValidModels).not.toHaveProperty('gemini-cli');
    expect(out.engineDefaultModels).not.toHaveProperty('gemini-cli');
    // Other engines are unaffected.
    expect(out.engineValidModels['claude-code']).toEqual(['claude-opus-4-8', 'claude-sonnet-4-6']);
    // engineAuth still reports gemini presence (used for RAG status display).
    expect(out.engineAuth['gemini-cli']).toBe(true);
  });

  it('uses codexSelectableModels override for the codex engine when provided', () => {
    const cfg = makeConfig();
    cfg.engineDefaultModels['codex-cli'] = 'gpt-5.5';
    cfg.engineValidModels['codex-cli'] = ['gpt-5.5', 'gpt-5.4'];
    const out = buildAuthenticatedModelConfig(
      cfg,
      {
        'claude-code': false,
        'cursor-agent': false,
        'gemini-cli': false,
        'codex-cli': true,
        'grok-cli': false,
        'muse-code': false,
      },
      { codexSelectableModels: ['gpt-5.6-sol', 'gpt-5.5', 'gpt-5.4'] },
    );
    // Capability-resolved list wins over the static config list.
    expect(out.engineValidModels['codex-cli']).toEqual(['gpt-5.6-sol', 'gpt-5.5', 'gpt-5.4']);
    // Default stays gpt-5.5 (still present in the override) — no surprise jump.
    expect(out.engineDefaultModels['codex-cli']).toBe('gpt-5.5');
  });

  it('uses the capability-gated default only when the CLI advertises it', () => {
    const cfg = makeConfig();
    cfg.engineDefaultModels['codex-cli'] = 'gpt-6.2-astra';
    cfg.engineValidModels['codex-cli'] = ['gpt-6-astra', 'gpt-6-sol'];
    const auth = {
      'claude-code': false,
      'cursor-agent': false,
      'gemini-cli': false,
      'codex-cli': true,
      'grok-cli': false,
      'muse-code': false,
    } as const;

    expect(
      buildAuthenticatedModelConfig(cfg, auth, {
        codexSelectableModels: ['gpt-6.2-astra', 'gpt-6-astra', 'gpt-6-sol'],
      }).engineDefaultModels['codex-cli'],
    ).toBe('gpt-6.2-astra');
  });

  it('falls back to the newest selectable Codex model when the default is not advertised', () => {
    // An installed CLI that predates gpt-6.2 must still get a usable default
    // instead of an empty one.
    const cfg = makeConfig();
    cfg.engineDefaultModels['codex-cli'] = 'gpt-6.2-astra';
    cfg.engineValidModels['codex-cli'] = ['gpt-6-astra', 'gpt-6-sol'];
    const auth = {
      'claude-code': false,
      'cursor-agent': false,
      'gemini-cli': false,
      'codex-cli': true,
      'grok-cli': false,
      'muse-code': false,
    } as const;

    expect(buildAuthenticatedModelConfig(cfg, auth).engineDefaultModels['codex-cli']).toBe(
      'gpt-6-astra',
    );
    expect(
      buildAuthenticatedModelConfig(cfg, auth, {
        codexSelectableModels: ['gpt-6.1-sol', 'gpt-6-astra', 'gpt-6-sol'],
      }).engineDefaultModels['codex-cli'],
    ).toBe('gpt-6.1-sol');
  });

  it('keeps authenticated Codex selectable when its models cache is missing', () => {
    // Mirrors GET /api/config/models: a fresh or unreadable Codex home has no
    // cache. An empty list would read as "signed out" to web and mobile, which
    // then move Codex sessions to another engine.
    const cfg = makeConfig();
    cfg.engineDefaultModels['codex-cli'] = CODEX_CAPABILITY_MODELS[0];
    cfg.engineValidModels['codex-cli'] = [...CODEX_CAPABILITY_MODELS, CODEX_AUTO_MODEL];
    const auth = {
      'claude-code': true,
      'cursor-agent': false,
      'gemini-cli': false,
      'codex-cli': true,
      'grok-cli': false,
      'muse-code': false,
    } as const;

    const out = buildAuthenticatedModelConfig(cfg, auth, {
      codexSelectableModels: resolveSelectableCodexModels(cfg.engineValidModels['codex-cli'], null),
    });

    expect(out.engineAuth['codex-cli']).toBe(true);
    expect(out.engineValidModels['codex-cli']).toEqual([CODEX_AUTO_MODEL]);
    expect(out.engineDefaultModels['codex-cli']).toBe(CODEX_AUTO_MODEL);
  });

  it('override is ignored when codex is unauthenticated (empty list)', () => {
    const cfg = makeConfig();
    const out = buildAuthenticatedModelConfig(
      cfg,
      {
        'claude-code': false,
        'cursor-agent': false,
        'gemini-cli': false,
        'codex-cli': false,
        'grok-cli': false,
        'muse-code': false,
      },
      { codexSelectableModels: ['gpt-5.6-sol', 'gpt-5.5'] },
    );
    expect(out.engineValidModels['codex-cli']).toEqual([]);
  });

  it('non-codex engines are unaffected by codexSelectableModels', () => {
    const out = buildAuthenticatedModelConfig(
      makeConfig(),
      {
        'claude-code': true,
        'cursor-agent': false,
        'gemini-cli': false,
        'codex-cli': true,
        'grok-cli': false,
        'muse-code': false,
      },
      { codexSelectableModels: ['gpt-5.6-sol'] },
    );
    expect(out.engineValidModels['claude-code']).toEqual(['claude-opus-4-8', 'claude-sonnet-4-6']);
    expect(out.engineValidModels['codex-cli']).toEqual(['gpt-5.6-sol']);
  });

  it('filters cursor-agent models to the Hub CLI allowlist when authenticated', () => {
    const cfg = makeConfig();
    cfg.engineValidModels['cursor-agent'] = [
      'gpt-5.3-codex-high',
      'composer-2',
      'composer-2.5',
      'composer-2-fast',
      'auto',
    ];
    cfg.engineDefaultModels['cursor-agent'] = 'gpt-5.3-codex-high';

    const out = buildAuthenticatedModelConfig(cfg, {
      'claude-code': false,
      'cursor-agent': true,
      'gemini-cli': false,
      'codex-cli': false,
      'grok-cli': false,
      'muse-code': false,
    });

    expect(out.engineValidModels['cursor-agent']).toEqual(['composer-2.5']);
    expect(out.engineDefaultModels['cursor-agent']).toBe('composer-2.5');
  });

  it('advertises Cursor Grok 4.5 with the exact CLI slug', () => {
    const cfg = makeConfig();
    cfg.engineValidModels['cursor-agent'] = ['cursor-grok-4.5-high'];
    cfg.engineDefaultModels['cursor-agent'] = 'cursor-grok-4.5-high';

    const out = buildAuthenticatedModelConfig(cfg, {
      'claude-code': false,
      'cursor-agent': true,
      'gemini-cli': false,
      'codex-cli': false,
      'grok-cli': false,
      'muse-code': false,
    });

    expect(out.engineValidModels['cursor-agent']).toEqual(['cursor-grok-4.5-high']);
    expect(out.engineDefaultModels['cursor-agent']).toBe('cursor-grok-4.5-high');
  });

  it('advertises Cursor Grok 4.6 with the exact CLI slug and keeps it as the default', () => {
    const cfg = makeConfig();
    cfg.engineValidModels['cursor-agent'] = [
      'cursor-grok-4.6-high',
      'composer-2.5',
      'gpt-5.3-codex-high',
    ];
    cfg.engineDefaultModels['cursor-agent'] = 'cursor-grok-4.6-high';

    const out = buildAuthenticatedModelConfig(cfg, {
      'claude-code': false,
      'cursor-agent': true,
      'gemini-cli': false,
      'codex-cli': false,
      'grok-cli': false,
      'muse-code': false,
    });

    expect(out.engineValidModels['cursor-agent']).toEqual(['cursor-grok-4.6-high', 'composer-2.5']);
    expect(out.engineDefaultModels['cursor-agent']).toBe('cursor-grok-4.6-high');
  });

  it('advertises Grok 4.7 with the exact CLI slug and keeps it as the default', () => {
    const cfg = makeConfig();
    cfg.engineValidModels['cursor-agent'] = [
      'grok-4.7-high',
      'grok-4.7-high-fast',
      'composer-2.5',
      'gpt-5.3-codex-high',
    ];
    cfg.engineDefaultModels['cursor-agent'] = 'grok-4.7-high';

    const out = buildAuthenticatedModelConfig(cfg, {
      'claude-code': false,
      'cursor-agent': true,
      'gemini-cli': false,
      'codex-cli': false,
      'grok-cli': false,
      'muse-code': false,
    });

    expect(out.engineValidModels['cursor-agent']).toEqual([
      'grok-4.7-high',
      'grok-4.7-high-fast',
      'composer-2.5',
    ]);
    expect(out.engineDefaultModels['cursor-agent']).toBe('grok-4.7-high');
  });
});

import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { AppConfig } from './types.js';

vi.mock('./user-preferences-store.js', () => ({
  getUserPreferencesRow: vi.fn(() => ({})),
}));

import {
  resolveAgentSpawnEngineAndModel,
  resolveEffectiveEngineAndModel,
  resolveEffectiveModel,
} from './effective-model.js';
import { getUserPreferencesRow } from './user-preferences-store.js';

function makeCfg(): AppConfig {
  const engineValidModels = {
    'claude-code': ['allowed-a'],
    'cursor-agent': ['allowed-b'],
  };

  return {
    port: 3051,
    host: '0.0.0.0',
    claudeBin: '/usr/local/bin/claude',
    cursorBin: '/usr/local/bin/agent',
    geminiBin: '/usr/local/bin/gemini',
    codexBin: '/usr/local/bin/codex',
    defaultCwd: '/tmp',
    dataDir: '/tmp',
    projectsDir: '/tmp/projects',
    defaultModel: 'claude-global',
    engineDefaultModels: {
      'claude-code': 'claude-hub',
      'cursor-agent': 'cursor-hub',
    },
    engineValidModels,
    defaultTimeoutMs: 1,
    docsTimeoutMs: 1,
    slackTimeoutMs: 1,
    multiAgentTurnTimeoutMs: 1,
    publicUrl: null,
    defaultReviewer: null,
    personalOAuth: null,
    apiKey: null,
    anthropicApiKey: null,
    claudeCodeOAuthToken: null,
    openaiApiKey: null,
    geminiApiKey: null,
    codexApiKey: null,
    cursorApiKey: null,
    slackWebhookUrl: null,
    desktopRuntime: 'auto',
    browserMaxConcurrentContexts: 3,
    browserIdleTimeoutMs: 300_000,
    browserAllowDownloads: false,
    browserAllowPrivateNetwork: false,
    browserBlockAdsTrackers: true,
    watchdog: {
      enabled: false,
      idleThresholdMs: 1,
      nudgeCooldownMs: 1,
      checkIntervalMs: 60_000,
      maxSoftNudges: 2,
      cardBudgetMs: 60 * 60 * 1000,
    },
    get allValidModels() {
      return Object.values(engineValidModels).flat();
    },
  } as unknown as AppConfig;
}

describe('resolveEffectiveModel', () => {
  const mockGet = vi.mocked(getUserPreferencesRow);

  beforeEach(() => {
    mockGet.mockReset();
    mockGet.mockReturnValue({});
  });

  it('returns explicit override first', () => {
    const cfg = makeCfg();
    const m = resolveEffectiveModel(cfg, 'claude-code', {
      explicitModel: 'explicit',
      agentModel: 'allowed-a',
      ownerUserId: 'u1',
    });
    expect(m).toBe('explicit');
  });

  it('uses agent model when it is valid for the engine', () => {
    const cfg = makeCfg();
    const m = resolveEffectiveModel(cfg, 'claude-code', {
      agentModel: 'allowed-a',
      ownerUserId: 'u1',
    });
    expect(m).toBe('allowed-a');
  });

  it('ignores agent model not in engine allowlist and falls back to hub default', () => {
    const cfg = makeCfg();
    const m = resolveEffectiveModel(cfg, 'claude-code', {
      agentModel: 'disallowed-on-purpose',
      ownerUserId: 'u1',
    });
    expect(m).toBe('claude-hub');
  });

  it('falls back to engineDefaultModels when agent empty', () => {
    const cfg = makeCfg();
    const m = resolveEffectiveModel(cfg, 'claude-code', {
      ownerUserId: null,
      agentModel: '',
    });
    expect(m).toBe('claude-hub');
  });

  it('does not consult the preferences store when agentId is absent', () => {
    const cfg = makeCfg();
    resolveEffectiveModel(cfg, 'claude-code', {
      agentModel: 'allowed-a',
      ownerUserId: 'u1',
    });
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('honors the per-user model override when valid for the engine', () => {
    const cfg = makeCfg();
    mockGet.mockReturnValue({ agentModelOverrides: { 'agent-x': 'allowed-a' } });
    const m = resolveEffectiveModel(cfg, 'claude-code', {
      agentId: 'agent-x',
      ownerUserId: 'u1',
      agentModel: '',
    });
    expect(m).toBe('allowed-a');
    expect(mockGet).toHaveBeenCalledWith('u1');
  });

  it('per-user model override beats the shared agent model', () => {
    const cfg = makeCfg();
    // 'allowed-a' and a second valid model for claude-code.
    cfg.engineValidModels['claude-code'] = ['allowed-a', 'allowed-a2'];
    mockGet.mockReturnValue({ agentModelOverrides: { 'agent-x': 'allowed-a2' } });
    const m = resolveEffectiveModel(cfg, 'claude-code', {
      agentId: 'agent-x',
      ownerUserId: 'u1',
      agentModel: 'allowed-a',
    });
    expect(m).toBe('allowed-a2');
  });

  it('does not use the shared agent or legacy global model for an owned agent', () => {
    const cfg = makeCfg();
    cfg.engineValidModels['claude-code'] = ['catalogue-fallback', 'shared-agent-model'];
    cfg.engineDefaultModels['claude-code'] = '';
    cfg.defaultModel = 'legacy-global-model';
    const m = resolveEffectiveModel(cfg, 'claude-code', {
      agentId: 'agent-x',
      ownerUserId: 'u1',
      agentModel: 'shared-agent-model',
    });
    expect(m).toBe('catalogue-fallback');
  });

  it('explicit model still beats the per-user model override', () => {
    const cfg = makeCfg();
    mockGet.mockReturnValue({ agentModelOverrides: { 'agent-x': 'allowed-a' } });
    const m = resolveEffectiveModel(cfg, 'claude-code', {
      agentId: 'agent-x',
      ownerUserId: 'u1',
      explicitModel: 'explicit',
    });
    expect(m).toBe('explicit');
  });

  it('ignores a per-user model override that is invalid for the engine', () => {
    const cfg = makeCfg();
    // 'allowed-a' belongs to claude-code, not cursor-agent.
    mockGet.mockReturnValue({ agentModelOverrides: { 'agent-x': 'allowed-a' } });
    const m = resolveEffectiveModel(cfg, 'cursor-agent', {
      agentId: 'agent-x',
      ownerUserId: 'u1',
      agentModel: '',
    });
    expect(m).toBe('cursor-hub');
  });
});

describe('resolveEffectiveModel — mode-aware default', () => {
  const mockGet = vi.mocked(getUserPreferencesRow);

  beforeEach(() => {
    mockGet.mockReset();
    mockGet.mockReturnValue({});
  });

  function makeModeCfg(): AppConfig {
    const cfg = makeCfg();
    cfg.engineValidModels['claude-code'] = ['allowed-a', 'wf-model', 'dev-model'];
    cfg.engineModeDefaultModels = {
      'claude-code': { workflow: 'wf-model', dev: 'dev-model' },
    };
    return cfg;
  }

  it('picks the workflow-mode default for a claude-code workflow project', () => {
    const cfg = makeModeCfg();
    const m = resolveEffectiveModel(cfg, 'claude-code', {
      ownerUserId: null,
      agentModel: '',
      projectMode: 'workflow',
    });
    expect(m).toBe('wf-model');
  });

  it('picks the dev-mode default for a claude-code dev/code project', () => {
    const cfg = makeModeCfg();
    const m = resolveEffectiveModel(cfg, 'claude-code', {
      ownerUserId: null,
      agentModel: '',
      projectMode: 'dev',
    });
    expect(m).toBe('dev-model');
  });

  it('falls back to the flat engine default when no projectMode is threaded', () => {
    const cfg = makeModeCfg();
    const m = resolveEffectiveModel(cfg, 'claude-code', {
      ownerUserId: null,
      agentModel: '',
    });
    expect(m).toBe('claude-hub');
  });

  it('ignores a mode default that is not valid for the engine', () => {
    const cfg = makeModeCfg();
    cfg.engineModeDefaultModels['claude-code'] = { workflow: 'not-in-allowlist' };
    const m = resolveEffectiveModel(cfg, 'claude-code', {
      ownerUserId: null,
      agentModel: '',
      projectMode: 'workflow',
    });
    expect(m).toBe('claude-hub');
  });

  it('lets an explicit model beat the mode default', () => {
    const cfg = makeModeCfg();
    const m = resolveEffectiveModel(cfg, 'claude-code', {
      explicitModel: 'allowed-a',
      projectMode: 'workflow',
      ownerUserId: 'u1',
    });
    expect(m).toBe('allowed-a');
  });

  it('lets a per-user model override beat the mode default', () => {
    const cfg = makeModeCfg();
    mockGet.mockReturnValue({ agentModelOverrides: { 'agent-x': 'allowed-a' } });
    const m = resolveEffectiveModel(cfg, 'claude-code', {
      agentId: 'agent-x',
      ownerUserId: 'u1',
      agentModel: '',
      projectMode: 'workflow',
    });
    expect(m).toBe('allowed-a');
  });

  it('lets a shared agent model (owner-less) beat the mode default', () => {
    const cfg = makeModeCfg();
    const m = resolveEffectiveModel(cfg, 'claude-code', {
      ownerUserId: null,
      agentModel: 'allowed-a',
      projectMode: 'workflow',
    });
    expect(m).toBe('allowed-a');
  });

  it('leaves an engine without a mode entry on its flat default', () => {
    const cfg = makeModeCfg();
    const m = resolveEffectiveModel(cfg, 'cursor-agent', {
      ownerUserId: null,
      agentModel: '',
      projectMode: 'workflow',
    });
    expect(m).toBe('cursor-hub');
  });
});

describe('resolveEffectiveEngineAndModel', () => {
  const mockGet = vi.mocked(getUserPreferencesRow);

  beforeEach(() => {
    mockGet.mockReset();
    mockGet.mockReturnValue({});
  });

  it('uses the engine catalogue instead of the shared model for an owned agent', () => {
    const cfg = makeCfg();
    const r = resolveEffectiveEngineAndModel(cfg, {
      agentId: 'agent-x',
      agentEngine: 'claude-code',
      agentModel: 'allowed-a',
      ownerUserId: 'u1',
    });
    expect(r.engine).toBe('claude-code');
    expect(r.model).toBe('claude-hub');
    expect(r.overrideApplied).toBe(false);
  });

  it("honors a user's per-agent engine override (with override model)", () => {
    const cfg = makeCfg();
    mockGet.mockReturnValue({
      agentEngineOverrides: {
        'agent-x': { engine: 'cursor-agent', model: 'allowed-b' },
      },
    });
    const r = resolveEffectiveEngineAndModel(cfg, {
      agentId: 'agent-x',
      agentEngine: 'claude-code',
      agentModel: 'allowed-a',
      ownerUserId: 'u1',
    });
    expect(r.engine).toBe('cursor-agent');
    expect(r.model).toBe('allowed-b');
    expect(r.overrideApplied).toBe(true);
  });

  it('falls through to per-engine default when override has no model', () => {
    const cfg = makeCfg();
    mockGet.mockReturnValue({
      agentEngineOverrides: { 'agent-x': { engine: 'cursor-agent' } },
    });
    const r = resolveEffectiveEngineAndModel(cfg, {
      agentId: 'agent-x',
      agentEngine: 'claude-code',
      agentModel: 'allowed-a', // belongs to claude-code; must NOT leak into cursor
      ownerUserId: 'u1',
    });
    expect(r.engine).toBe('cursor-agent');
    expect(r.model).toBe('cursor-hub');
    expect(r.overrideApplied).toBe(true);
  });

  it('skips override when ownerUserId is null', () => {
    const cfg = makeCfg();
    mockGet.mockReturnValue({
      agentEngineOverrides: { 'agent-x': { engine: 'cursor-agent', model: 'allowed-b' } },
    });
    const r = resolveEffectiveEngineAndModel(cfg, {
      agentId: 'agent-x',
      agentEngine: 'claude-code',
      agentModel: 'allowed-a',
      ownerUserId: null,
    });
    expect(r.engine).toBe('claude-code');
    expect(r.model).toBe('allowed-a');
    expect(r.overrideApplied).toBe(false);
  });

  it('explicitEngine wins over per-user override', () => {
    const cfg = makeCfg();
    mockGet.mockReturnValue({
      agentEngineOverrides: { 'agent-x': { engine: 'cursor-agent', model: 'allowed-b' } },
    });
    const r = resolveEffectiveEngineAndModel(cfg, {
      agentId: 'agent-x',
      agentEngine: 'claude-code',
      agentModel: 'allowed-a',
      ownerUserId: 'u1',
      explicitEngine: 'claude-code',
      explicitModel: 'allowed-a',
    });
    expect(r.engine).toBe('claude-code');
    expect(r.model).toBe('allowed-a');
    expect(r.overrideApplied).toBe(false);
  });

  it('consults the preferences store for both the engine and model maps', () => {
    const cfg = makeCfg();
    mockGet.mockReturnValue({});
    resolveEffectiveEngineAndModel(cfg, {
      agentId: 'agent-x',
      agentEngine: 'claude-code',
      agentModel: 'allowed-a',
      ownerUserId: 'u1',
    });
    // Once for agentEngineOverrides, once for agentModelOverrides.
    expect(mockGet).toHaveBeenCalledTimes(2);
    expect(mockGet).toHaveBeenCalledWith('u1');
  });

  it('applies the per-user model override on the shared engine', () => {
    const cfg = makeCfg();
    cfg.engineValidModels['claude-code'] = ['allowed-a', 'allowed-a2'];
    mockGet.mockReturnValue({ agentModelOverrides: { 'agent-x': 'allowed-a2' } });
    const r = resolveEffectiveEngineAndModel(cfg, {
      agentId: 'agent-x',
      agentEngine: 'claude-code',
      agentModel: 'allowed-a',
      ownerUserId: 'u1',
    });
    // Engine is untouched (shared); only the model reflects the user's pick.
    expect(r.engine).toBe('claude-code');
    expect(r.model).toBe('allowed-a2');
    expect(r.overrideApplied).toBe(false);
  });

  it('threads projectMode into the mode-aware default for an owned agent', () => {
    const cfg = makeCfg();
    cfg.engineValidModels['claude-code'] = ['allowed-a', 'wf-model', 'dev-model'];
    cfg.engineModeDefaultModels = {
      'claude-code': { workflow: 'wf-model', dev: 'dev-model' },
    };
    const r = resolveEffectiveEngineAndModel(cfg, {
      agentId: 'agent-x',
      agentEngine: 'claude-code',
      agentModel: '',
      ownerUserId: 'u1',
      projectMode: 'workflow',
    });
    expect(r.engine).toBe('claude-code');
    expect(r.model).toBe('wf-model');
    expect(r.overrideApplied).toBe(false);
  });
});

describe('resolveAgentSpawnEngineAndModel', () => {
  const mockGet = vi.mocked(getUserPreferencesRow);

  beforeEach(() => {
    mockGet.mockReset();
    mockGet.mockReturnValue({});
  });

  it("uses the owner's engine override over the agent's shared engine", () => {
    mockGet.mockReturnValue({ agentEngineOverrides: { a1: { engine: 'claude-code' } } });
    expect(
      resolveAgentSpawnEngineAndModel(
        makeCfg(),
        { id: 'a1', engine: 'cursor-agent', model: 'allowed-b' },
        'user-1',
      ),
    ).toEqual({ engine: 'claude-code', model: makeCfg().engineDefaultModels['claude-code'] });
  });

  it('falls back to the shared engine without an owner', () => {
    expect(
      resolveAgentSpawnEngineAndModel(
        makeCfg(),
        { id: 'a1', engine: 'cursor-agent', model: 'allowed-b' },
        null,
      ),
    ).toEqual({ engine: 'cursor-agent', model: 'allowed-b' });
  });

  it('defaults to claude-code when the agent has no engine', () => {
    expect(resolveAgentSpawnEngineAndModel(makeCfg(), { id: 'a1' }, null).engine).toBe(
      'claude-code',
    );
  });
});

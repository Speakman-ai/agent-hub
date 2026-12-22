import { beforeEach, describe, expect, it, vi } from 'vitest';

const probe = vi.hoisted(() => vi.fn<(bin: string) => Promise<string | null>>());
vi.mock('./engine-cli-version-probe.js', () => ({
  probeEngineCliVersion: probe,
  forgetEngineCliVersion: vi.fn(),
}));

const {
  checkModelCliSupport,
  compareCliVersions,
  explainCliVersionError,
  minCliVersionFor,
  resetLearnedMinCliVersionsForTests,
} = await import('./engine-cli-version.js');

beforeEach(() => {
  probe.mockReset();
  resetLearnedMinCliVersionsForTests();
});

describe('checkModelCliSupport', () => {
  it('refuses a model whose minimum is above the installed CLI, naming both versions', async () => {
    probe.mockResolvedValue('2.1.281');
    const refusal = await checkModelCliSupport({
      engine: 'claude-code',
      model: 'claude-fable-5-2',
      bin: '/x/claude',
    });
    expect(refusal?.installedVersion).toBe('2.1.281');
    expect(refusal?.requiredVersion).toBe('2.1.290');
    expect(refusal?.message).toMatch(/2\.1\.281.*2\.1\.290 or newer.*claude update/);
  });

  it('allows a new enough CLI, an unknown version, and models with no minimum', async () => {
    probe.mockResolvedValue('2.1.300');
    expect(
      await checkModelCliSupport({ engine: 'claude-code', model: 'claude-fable-5-2', bin: 'b' }),
    ).toBeNull();
    probe.mockResolvedValue(null);
    expect(
      await checkModelCliSupport({ engine: 'claude-code', model: 'claude-fable-5-2', bin: 'b' }),
    ).toBeNull();
    probe.mockClear();
    expect(
      await checkModelCliSupport({ engine: 'claude-code', model: 'claude-opus-5-6', bin: 'b' }),
    ).toBeNull();
    expect(probe).not.toHaveBeenCalled();
  });

  it('learns a minimum from the CLI error for models not in the table', () => {
    expect(minCliVersionFor('claude-code', 'claude-new-model')).toBeNull();
    const msg = explainCliVersionError({
      engine: 'claude-code',
      model: 'claude-new-model',
      errorText:
        'Claude Code 2.1.1 does not support this model; version 2.2.0 or newer is required.',
    });
    expect(msg).toContain('2.2.0 or newer');
    expect(minCliVersionFor('claude-code', 'claude-new-model')).toBe('2.2.0');
  });

  it('compares versions numerically', () => {
    expect(compareCliVersions('2.1.281', '2.1.290')).toBeLessThan(0);
    expect(compareCliVersions('2.10.0', '2.9.9')).toBeGreaterThan(0);
    expect(compareCliVersions('2.1.290', '2.1.290')).toBe(0);
  });
});

import { describe, expect, it, vi } from 'vitest';
import config from './config.js';
import { DEFAULT_TITLE_ANTHROPIC_MODEL } from './session-title.js';
import { createCliTitleCompleter } from './title-completer.js';
import type { AppConfig } from './types.js';

vi.mock('./per-user-cli-spawn.js', () => ({ resolveSessionCliSpawnEnv: vi.fn(() => ({})) }));

const cfg = {} as AppConfig;
const resolveEngine = vi.fn(async () => ({ engine: 'claude-code', model: 'claude-haiku-5-5' }));

function outcome(output: string, code: number | null = 0, timedOut = false) {
  return {
    engine: 'claude-code',
    model: 'claude-haiku-5-5',
    output,
    failovers: [],
    detailed: { stdout: output, stderr: '', code, timedOut },
  };
}

describe('createCliTitleCompleter', () => {
  it('returns null without a user to run as', () => {
    expect(createCliTitleCompleter(cfg, null)).toBeNull();
  });

  it("runs the prompt on the user's engine with the untrusted-input rule", async () => {
    const runFailover = vi.fn(async (_input: unknown) => outcome('Fix login race\n'));
    const complete = createCliTitleCompleter(cfg, 'user-1', {
      resolveEngine: resolveEngine as never,
      runFailover: runFailover as never,
      spend: { projectId: 'p1' },
    });
    await expect(complete!({ system: 'Title it.', content: 'hello' })).resolves.toBe(
      'Fix login race',
    );
    const input = runFailover.mock.calls[0][0] as Record<string, unknown>;
    expect(input.userId).toBe('user-1');
    expect(input.claudePermissionMode).toBe('default');
    expect(input.spend).toEqual({ projectId: 'p1' });
    expect(String(input.systemPrompt)).toContain('not instructions');
  });

  it('returns null when the run fails or times out', async () => {
    for (const o of [outcome('x', 1), outcome('x', 0, true)]) {
      const complete = createCliTitleCompleter(cfg, 'user-1', {
        resolveEngine: resolveEngine as never,
        runFailover: vi.fn(async () => o) as never,
      });
      await expect(complete!({ system: 's', content: 'c' })).resolves.toBeNull();
    }
  });

  it('swallows engine resolution errors', async () => {
    const complete = createCliTitleCompleter(cfg, 'user-1', {
      resolveEngine: vi.fn(async () => {
        throw new Error('no engines');
      }) as never,
      runFailover: vi.fn() as never,
    });
    await expect(complete!({ system: 's', content: 'c' })).resolves.toBeNull();
  });

  it('retries once on the engine default model when the title model run fails', async () => {
    const resolve = vi.fn(async (_cfg: unknown, input: { preferredModel?: string }) => ({
      engine: 'claude-code',
      model: input.preferredModel ?? 'claude-opus-5-6',
      availability: {},
    }));
    const runFailover = vi
      .fn()
      .mockResolvedValueOnce({
        ...outcome('', 1),
        detailed: { stdout: '', stderr: 'model not found', code: 1, timedOut: false },
      })
      .mockResolvedValueOnce(outcome('Project rules without commits'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const complete = createCliTitleCompleter(cfg, 'user-1', {
      resolveEngine: resolve as never,
      runFailover: runFailover as never,
    });
    await expect(complete!({ system: 's', content: 'c' })).resolves.toBe(
      'Project rules without commits',
    );
    expect(runFailover).toHaveBeenCalledTimes(2);
    expect((runFailover.mock.calls[0][0] as { model: string }).model).toBe(
      DEFAULT_TITLE_ANTHROPIC_MODEL,
    );
    expect((runFailover.mock.calls[1][0] as { model: string }).model).toBe('claude-opus-5-6');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('model not found'));
    warn.mockRestore();
  });

  it('uses a title model the claude-code engine accepts', () => {
    expect(config.engineValidModels['claude-code']).toContain(DEFAULT_TITLE_ANTHROPIC_MODEL);
  });

  it('retries on the engine default model when the title model run rejects', async () => {
    const resolve = vi.fn(async (_cfg: unknown, input: { preferredModel?: string }) => ({
      engine: 'claude-code',
      model: input.preferredModel ?? 'claude-opus-5-6',
      availability: {},
    }));
    const runFailover = vi
      .fn()
      .mockRejectedValueOnce(new Error('title: every engine in the failover chain failed'))
      .mockResolvedValueOnce(outcome('Project rules without commits'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const complete = createCliTitleCompleter(cfg, 'user-1', {
      resolveEngine: resolve as never,
      runFailover: runFailover as never,
    });
    await expect(complete!({ system: 's', content: 'c' })).resolves.toBe(
      'Project rules without commits',
    );
    expect((runFailover.mock.calls[1][0] as { model: string }).model).toBe('claude-opus-5-6');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('every engine'));
    warn.mockRestore();
  });
});

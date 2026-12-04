import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createAiUsageStore, localDay, USAGE_RETENTION_DAYS } from './ai-usage-store.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'ai-usage-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function at(day: string) {
  return new Date(`${day}T10:00:00`);
}

describe('AI usage counters', () => {
  it('sums today and the last 30 days per provider, with a per-model breakdown', () => {
    let now = at('2026-11-20');
    const usage = createAiUsageStore(dir, { now: () => now, writeDelayMs: 60_000 });
    usage.record({ provider: 'openai', purpose: 'edit', model: 'gpt-4.1', inputTokens: 100 });
    now = at('2026-12-04');
    usage.record({
      provider: 'openai',
      purpose: 'completion',
      model: 'gpt-4.1-mini',
      inputTokens: 10,
      outputTokens: 5,
      cachedInputTokens: 4,
    });
    usage.record({ provider: 'openai', purpose: 'completion', model: 'gpt-4.1-mini', error: true });
    usage.record({ provider: 'anthropic', purpose: 'edit', model: 'claude', outputTokens: 7 });
    const s = usage.summary();
    expect(s.today).toBe('2026-12-04');
    expect(s.providers.map((p) => p.provider)).toEqual(['anthropic', 'openai']);
    const openai = s.providers[1];
    expect(openai.today).toEqual({
      requests: 2,
      inputTokens: 10,
      outputTokens: 5,
      cachedInputTokens: 4,
      errors: 1,
    });
    expect(openai.last30Days).toMatchObject({ requests: 3, inputTokens: 110 });
    expect(openai.breakdown.map((b) => [b.model, b.purpose, b.last30Days.requests])).toEqual([
      ['gpt-4.1-mini', 'completion', 2],
      ['gpt-4.1', 'edit', 1],
    ]);
  });

  it('leaves days older than 30 out of the summary and drops them after the retention period', () => {
    let now = at('2026-08-01');
    const usage = createAiUsageStore(dir, { now: () => now, writeDelayMs: 60_000 });
    usage.record({ provider: 'gemini', purpose: 'edit', model: 'g', inputTokens: 1 });
    now = at('2026-09-15');
    usage.record({ provider: 'gemini', purpose: 'edit', model: 'g', inputTokens: 2 });
    now = at('2026-10-01');
    expect(usage.summary().providers[0].last30Days.inputTokens).toBe(2);
    usage.flush();
    const saved = JSON.parse(readFileSync(usage.file, 'utf8'));
    expect(Object.keys(saved.days)).toEqual(['2026-08-01', '2026-09-15']);
    now = new Date(at('2026-08-01').getTime() + USAGE_RETENTION_DAYS * 86_400_000);
    usage.flush();
    expect(Object.keys(JSON.parse(readFileSync(usage.file, 'utf8')).days)).toEqual(['2026-09-15']);
  });

  it('writes once after a burst, and reloads what it wrote', async () => {
    const writes: string[] = [];
    const usage = createAiUsageStore(dir, {
      writeDelayMs: 10,
      write: (file, contents) => {
        writes.push(contents);
        writeFileSync(file, contents);
      },
    });
    for (let i = 0; i < 5; i += 1) {
      usage.record({ provider: 'openai', purpose: 'completion', model: 'm', outputTokens: 1 });
    }
    expect(writes).toHaveLength(0);
    await vi.waitFor(() => expect(writes).toHaveLength(1));
    const again = createAiUsageStore(dir);
    expect(again.summary().providers[0].today).toMatchObject({ requests: 5, outputTokens: 5 });
  });

  it('resets one provider or all', () => {
    const usage = createAiUsageStore(dir, { writeDelayMs: 60_000 });
    usage.record({ provider: 'openai', purpose: 'completion', model: 'm' });
    usage.record({ provider: 'custom', purpose: 'edit', model: 'x|y' });
    usage.reset('openai');
    expect(usage.summary().providers.map((p) => [p.provider, p.breakdown[0].model])).toEqual([
      ['custom', 'x|y'],
    ]);
    usage.reset();
    expect(usage.summary().providers).toEqual([]);
    expect(existsSync(usage.file)).toBe(true);
  });

  it('ignores a damaged file', () => {
    writeFileSync(
      path.join(dir, 'ai-usage.json'),
      JSON.stringify({
        days: {
          bad: {},
          [localDay(new Date())]: {
            'nope|edit|m': { requests: 3 },
            'openai|edit|m': { requests: -4, inputTokens: 'x', outputTokens: 2 },
          },
        },
      }),
    );
    const usage = createAiUsageStore(dir);
    expect(usage.summary().providers).toEqual([
      expect.objectContaining({
        provider: 'openai',
        today: { requests: 0, inputTokens: 0, outputTokens: 2, cachedInputTokens: 0, errors: 0 },
      }),
    ]);
  });
});

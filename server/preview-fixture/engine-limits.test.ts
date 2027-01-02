import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyEngineFailure, parseUsageResetAtMs } from '../engine-failover.js';
import { createStreamParser } from '../stream-parser.js';

const DIR = path.dirname(fileURLToPath(import.meta.url));

/** The error a stand-in's turn ends in, as the chat handler reads it. */
function errorOf(engine: string, script: string, args: string[], input = ''): string | null {
  const run = spawnSync(path.join(DIR, script), args, { input, encoding: 'utf8' });
  const parser = createStreamParser(engine);
  const events = [...parser.feed(run.stdout), ...parser.flush()];
  const failed = events.find((e) => e.type === 'result' && e.isError);
  expect(run.status).toBe(failed ? 1 : 0);
  return failed?.type === 'result' ? failed.text : null;
}
const claude = (prompt: string) =>
  errorOf('claude-code', 'fake-agent-cli.sh', ['--output-format', 'stream-json', '--', prompt]);
const codex = (prompt: string) => errorOf('codex-cli', 'fake-codex-cli.sh', ['exec', '-'], prompt);

describe('stand-ins that reach a limit', () => {
  it('report the spend limit with a date to come', () => {
    const error = claude('please reach the usage limit now');
    expect(error).toContain('You have reached your specified API usage limits.');
    expect(classifyEngineFailure(error)).toBe('usage-exhausted');
    expect(parseUsageResetAtMs(error)).toBeGreaterThan(Date.now());
    expect(classifyEngineFailure(codex('please reach the Codex limit'))).toBe('usage-exhausted');
  });

  it.each([
    'send a prompt that is too long',
    'break the content policy',
    'send an invalid request',
    'reach the limit with a long prompt',
  ])('report an error no other engine would get past: %s', (phrase) => {
    expect(classifyEngineFailure(claude(phrase))).toBe('permanent');
  });

  it('answer everything else', () => {
    expect(codex('please reach the usage limit now')).toBeNull();
    expect(
      errorOf('grok-cli', 'fake-grok-cli.sh', ['-p', 'hi', '--output-format', 'streaming-json']),
    ).toBeNull();
  });
});

import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseReActBlock } from '../chat.js';
import { BROWSER_DIALOG_SESSIONS } from './browser-dialog-page.js';
import { PREVIEW_FIXTURE } from './fixture.js';

const cli = fileURLToPath(new URL('fake-agent-cli.sh', import.meta.url));
function reply(prompt: string): string {
  const lines = execFileSync(cli, ['--print', '--', prompt], { input: '', encoding: 'utf8' })
    .trim()
    .split('\n');
  return lines.map((s) => JSON.parse(s)).find((e) => e.type === 'result').result;
}

describe('native dialog sample agent', () => {
  it('seeds both named sessions with messages for the importer', () => {
    for (const name of BROWSER_DIALOG_SESSIONS) {
      expect(
        PREVIEW_FIXTURE.sessions.find((s) => s.name === name)?.messages.length,
      ).toBeGreaterThan(0);
    }
  });
  it.each(['accept', 'dismiss', 'unanswered', 'prompt', 'alert', 'leave', 'ordinary', 'blocked'])(
    'runs real tools for %s and repeats their actual observations',
    (command) => {
      const first = reply(`dialog sample ${command}`);
      const parsed = parseReActBlock(first);
      expect(parsed).not.toHaveProperty('error');
      if ('error' in parsed) throw new Error(parsed.detail);
      expect(parsed.actions.at(-1)?.tool).toBe(command === 'blocked' ? 'browser' : 'preview');
      const observed = '## Preview: click\nClick failed: button missing\nSurface: preview';
      const last = reply(`${observed}\nContinue your previous answer.`);
      expect(last).toContain('Click failed: button missing');
      expect(last).not.toContain('<agenthub:react>');
    },
  );
  it('does not turn an ordinary message into a browser command', () => {
    expect(reply('hello')).not.toContain('<agenthub:react>');
  });
});

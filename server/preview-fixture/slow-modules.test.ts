import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractAskBlocks } from '../../shared/utils/extractAskBlocks.js';
import { extractForwardBlocks } from '../../shared/utils/extractForwardBlocks.js';
import { extractPollerBlocks } from '../../shared/utils/sessionPoller.js';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fake-agent-cli.sh');

function reply(prompt: string): string {
  const out = execFileSync(CLI, ['--output-format', 'stream-json', '--', prompt], {
    input: '',
    encoding: 'utf8',
    env: { ...process.env, FAKE_AGENT_PAUSE_SECONDS: '0' },
  });
  return JSON.parse(out.trim().split('\n').at(-1)!).result as string;
}

describe('stand-in replies that pause halfway through a block', () => {
  it('end as blocks the chat turns into cards', () => {
    expect(extractAskBlocks(reply('write a question slowly')).asks).toHaveLength(1);
    expect(extractForwardBlocks(reply('write a forward card slowly')).forwards).toHaveLength(1);
    expect(extractPollerBlocks(reply('write a scheduled check slowly')).pollers).toHaveLength(1);

    const form = reply('write a credential form slowly');
    const body = /```agenthub:credential-request\n(.*)\n```$/s.exec(form)?.[1] ?? '';
    expect(JSON.parse(body).fields.map((f: { key: string }) => f.key)).toEqual([
      'username',
      'password',
    ]);
    expect(reply('write a config example slowly')).toMatch(/```json\n\{.*"retries": 3 \}\n```$/s);
  });
});

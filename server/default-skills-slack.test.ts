import { describe, expect, it } from 'vitest';
import { spawnSync } from 'child_process';
import { chmodSync, mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const SCRIPT = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'default-skills/slack/scripts/slack.sh',
);

/** Runs slack.sh against a stand-in ah-api.sh that prints its arguments and stdin. */
function run(args: string[]) {
  const dir = mkdtempSync(path.join(tmpdir(), 'slack-sh-'));
  const stub = path.join(dir, 'ah-api.sh');
  writeFileSync(stub, '#!/usr/bin/env bash\necho "$1 $2"\n[[ "$1" == POST ]] && cat\nexit 0\n');
  chmodSync(stub, 0o755);
  return spawnSync('bash', [SCRIPT, ...args], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, AGENT_HUB_SESSION_ID: 's1' },
  });
}

describe('slack.sh', () => {
  it('reads a conversation page or a thread', () => {
    const base = 'GET /api/me/slack/connections/w1/conversations/C1/messages';
    expect(run(['messages', 'w1', 'C1']).stdout.trim()).toBe(base);
    expect(run(['messages', 'w1', 'C1', '--before', '1.2']).stdout.trim()).toBe(
      `${base}?before=1.2`,
    );
    expect(run(['messages', 'w1', 'C1', '--thread', '1.2']).stdout.trim()).toBe(
      `${base}?threadTs=1.2`,
    );
  });

  it('sends the text as JSON and says it is only a draft', () => {
    const text = 'it\'s "done" $(whoami)';
    const r = run(['send', 'w1', 'C1', '--text', text, '--thread', '1.2']);
    const body = r.stdout.slice(r.stdout.indexOf('{'));
    expect(JSON.parse(body)).toEqual({ text, threadTs: '1.2' });
    expect(r.stderr).toContain('NOT SENT YET');
  });

  it('fails without a workspace, channel or text', () => {
    for (const args of [['mentions'], ['messages', 'w1'], ['send', 'w1', 'C1']]) {
      expect(run(args).status).toBe(2);
    }
  });
});

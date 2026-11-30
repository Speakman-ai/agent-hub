import { spawnSync } from 'child_process';
import { fork as forkProcess } from 'node:child_process';
import * as childProcess from 'child_process';
// Not child_process: a local helper that happens to share the name.
function spawn(cmd: string) {
  return cmd;
}
spawn('claude');
// A regex call named exec.
/claude/.exec('claude');
spawnSync('claude', []);
forkProcess('muse');
childProcess.execSync('grok --version');
const cp = require('child_process');
cp.spawnSync('codex', ['exec']);
const { execFile } = require('node:child_process');
execFile('gemini', []);
const { execa } = await import('execa');
execa('claude', []);

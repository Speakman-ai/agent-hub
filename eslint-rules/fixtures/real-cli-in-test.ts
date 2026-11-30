import { spawn, execFileSync } from 'child_process';
import * as cp from 'child_process';
spawn('claude', ['-p', 'hi']);
execFileSync('/usr/local/bin/codex', ['exec']);
cp.exec(`cursor-agent --print hi`);
// Not a spawn of a CLI: a regex call, a config value, another binary.
/claude/.exec('claude');
spawn(process.env.CLAUDE_BIN ?? 'node', []);
spawn('node', ['claude.js']);

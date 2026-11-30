import { spawn } from 'child_process';
const bin = '/usr/local/bin/claude';
const grok = `~/.local/bin/grok`;
spawn('gemini', ['--version']);
// Fine: a path built from config, a bare name in a message, a different tool.
const fromConfig = [process.env.HOME, '.local', 'bin', 'claude'].join('/');
const label = 'claude';
const git = '/usr/bin/git';
export { bin, grok, fromConfig, label, git };

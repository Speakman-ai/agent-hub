import { execFile, execSync, spawn } from 'child_process';
import { promisify } from 'util';
const execFileAsync = promisify(execFile);
export const run = (name: string) => execFileAsync('docker', ['run', '-e', `A=${name}`]);
export const info = (name: string) => execSync(`docker inspect ${name}`);
// Fine: spawn errors hold no arguments, other programs, a regex.
export const load = () => spawn('docker', ['load']);
export const git = () => execFileAsync('git', ['status']);
export const match = /x/.exec('docker');

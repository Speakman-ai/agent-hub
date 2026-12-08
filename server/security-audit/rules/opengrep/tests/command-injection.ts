import { exec, execSync, spawn } from 'child_process';
import * as cp from 'child_process';

export function run(name: string, args: string[]) {
  // ruleid: js-command-injection-exec
  exec(`git log ${name}`);
  // ruleid: js-command-injection-exec
  cp.execSync('ls ' + name);
  // ok: js-command-injection-exec
  execSync('git status');
  // ok: js-command-injection-exec
  execSync(`git status`);
  // ruleid: js-command-injection-spawn-shell
  spawn(name, args, { shell: true });
  // ruleid: js-command-injection-spawn-shell
  cp.spawn('sh', ['-c', name], { shell: true });
  // ok: js-command-injection-spawn-shell
  spawn('git', ['log', name]);
  // ok: js-command-injection-spawn-shell
  spawn('npm', ['ci'], { shell: true });
}

export function migrate(db: { exec(sql: string): void }, table: string) {
  // ok: js-command-injection-exec
  db.exec(`DROP TABLE ${table}`);
}

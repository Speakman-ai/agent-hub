/**
 * Runs git for the Hub, in a process small enough that starting children is
 * cheap. See git-exec.ts, which starts it and speaks its messages.
 */
import { execFile } from 'child_process';

let running = 0;
const children = new Map();
let hubGone = false;

function reply(message) {
  running -= 1;
  children.delete(message.id);
  if (process.connected) process.send(message, () => {});
  if (hubGone && running === 0) process.exit(0);
}

process.on('message', ({ id, args, options, cancel }) => {
  if (cancel !== undefined) {
    children.get(cancel)?.kill();
    return;
  }
  running += 1;
  try {
    const child = execFile('git', args, options, (err, stdout, stderr) => {
      reply({
        id,
        stdout,
        stderr,
        error: err && {
          message: err.message,
          code: err.code,
          errno: err.errno,
          syscall: err.syscall,
          path: err.path,
          killed: err.killed,
          signal: err.signal,
          cmd: err.cmd,
        },
      });
    });
    children.set(id, child);
  } catch (err) {
    reply({ id, stdout: '', stderr: '', error: { message: err.message, code: err.code } });
  }
});

// Let git finish what it started when the Hub goes away, then leave.
process.on('disconnect', () => {
  hubGone = true;
  if (running === 0) process.exit(0);
});

process.send({ ready: true });

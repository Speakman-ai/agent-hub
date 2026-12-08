/**
 * Local preview's dev servers, run as background shells of the local server.
 *
 * The background shell runtime already supervises long-running commands:
 * own process group, stop with a grace period and force kill, a finished
 * status only once the group is gone, log capture, reaping after restart,
 * and the Background shells panel. Local preview reuses it rather than
 * keeping a second process supervisor.
 */
import type { BackgroundShellRuntime } from '../background-shells/background-shell-runtime.js';
import type { DevServerHost } from './local-preview.js';

type ShellRuntime = Pick<
  BackgroundShellRuntime,
  'start' | 'stop' | 'getById' | 'getLogTail' | 'subscribeFinalize'
>;

export function backgroundShellDevServerHost(runtime: ShellRuntime, label: string): DevServerHost {
  return {
    start: ({ sessionId, projectId, command, cwd }) =>
      // Not watched: a dev server runs until stopped and must not wake the agent.
      // A service shell: it serves the app, so browser saves do not wait for it.
      runtime.start({ sessionId, projectId, command, cwd, label, watch: false, service: true }).id,
    stop: async (shellId) => {
      await runtime.stop(shellId);
    },
    status: (shellId) => {
      const row = runtime.getById(shellId);
      return row
        ? { running: row.status === 'running', status: row.status, exitCode: row.exit_code }
        : null;
    },
    logTail: (shellId, limit) => runtime.getLogTail(shellId, limit),
    onEnded: (listener) => runtime.subscribeFinalize((row) => listener(row.id)),
  };
}

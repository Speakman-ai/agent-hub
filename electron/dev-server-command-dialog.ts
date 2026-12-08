/**
 * The dialog that asks before a Hub's dev server command runs on this
 * computer for a linked project (first time, or after it or its folder
 * changed). The local
 * server asks over the remote Hubs bridge (`confirmDevServerCommand`) and
 * remembers the answer; this module only validates the request and words it.
 */
import { RemoteHubError } from './remote-hub-service.js';
import { DEV_SERVER_SHELL_COMMAND_MAX_CHARS } from '../shared/utils/desktopRunnerProtocol.js';

export interface DevServerCommandConfirm {
  hubUrl: string;
  projectId: string;
  command: string;
  /** The folder it runs in, relative to the linked folder ('.' for the folder itself). */
  cwd: string;
  droppedEnv: string[];
}

export function parseDevServerCommandConfirm(
  args: Record<string, unknown>,
): DevServerCommandConfirm {
  const str = (v: unknown, max: number) =>
    typeof v === 'string' && v.trim() && v.length <= max ? v : null;
  const hubUrl = str(args.hubUrl, 2048);
  const projectId = str(args.projectId, 512);
  const command = str(args.command, DEV_SERVER_SHELL_COMMAND_MAX_CHARS);
  if (!hubUrl || !projectId || !command) {
    throw new RemoteHubError('invalid_request', 'hubUrl, projectId and command are required.');
  }
  const droppedEnv = Array.isArray(args.droppedEnv)
    ? args.droppedEnv.filter((v): v is string => typeof v === 'string').slice(0, 64)
    : [];
  const cwd = str(args.cwd, 1024) ?? '.';
  return { hubUrl, projectId, command, cwd, droppedEnv };
}

function hostOf(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

export function devServerCommandDialogOptions(req: DevServerCommandConfirm) {
  const dropped = req.droppedEnv.length
    ? `\n\nNot set, because they can run code before the command: ${req.droppedEnv.join(', ')}.`
    : '';
  return {
    type: 'warning' as const,
    buttons: ['Run it', "Don't run"],
    defaultId: 1,
    cancelId: 1,
    message: `Run this dev server command from ${hostOf(req.hubUrl)}?`,
    detail:
      `The project ${req.projectId} on this Hub wants to start its preview with a command ` +
      'that is new or changed. It runs with your user account in ' +
      (req.cwd === '.' ? 'your linked folder' : `${req.cwd} in your linked folder`) +
      ':\n\n' +
      `${req.command}${dropped}\n\n` +
      'Run it only if you recognize it. Agent Hub asks again whenever it changes.',
  };
}

/**
 * Whether this server may open a session shell on its own host.
 *
 * Off by default on a Hub server: the shell runs as the Hub's OS user, and the
 * Landlock sandbox does not cover network (including the Hub API on loopback),
 * UNIX sockets or chmod, so it is not a boundary for untrusted tenants. On by
 * default in the desktop app's local server, where the shell belongs to the
 * person at the machine. A desktop-run session's shell runs on its machine, not
 * here, and is not affected.
 *
 * `AGENT_HUB_HOSTED_TERMINAL=on` turns it back on for a Hub whose sessions run
 * in an isolated VM per tenant; `off` forces it off anywhere.
 */

import { isLocalBundledServer } from '../local-mode.js';

export const HOSTED_TERMINAL_DISABLED_CODE = 'terminal_disabled';
export const HOSTED_TERMINAL_DISABLED_MESSAGE =
  'The terminal is turned off on this server. Open the session in the Agent Hub desktop app to use a terminal.';

export interface HostedTerminalOpts {
  env?: NodeJS.ProcessEnv;
  localBundled?: boolean;
}

export function isHostedTerminalEnabled(opts: HostedTerminalOpts = {}): boolean {
  const flag = (opts.env ?? process.env).AGENT_HUB_HOSTED_TERMINAL?.trim().toLowerCase();
  if (flag === 'on' || flag === '1' || flag === 'true' || flag === 'yes') return true;
  if (flag === 'off' || flag === '0' || flag === 'false' || flag === 'no') return false;
  return opts.localBundled ?? isLocalBundledServer();
}

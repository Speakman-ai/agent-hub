import { existsSync } from 'fs';
import { createRequire } from 'module';
import type { HostPtyFactory, HostPtyLike } from './host-session-env.js';
import {
  prepareNodePtySpawnHelper,
  resolveNodePtySpawnHelper,
  spawnHelperProblem,
} from './node-pty-spawn-helper.js';

const require = createRequire(import.meta.url);

/** Where terminal start failures go; stderr is teed into the desktop app's server.log. */
export const ptyFailureLog = { error: (msg: string) => console.error(msg) };

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** node-pty's native error carries no errno; name the launcher and why it can't run. */
function spawnFailureDetail(cwd: string, platform: NodeJS.Platform): string {
  const parts: string[] = [];
  if (!existsSync(cwd)) parts.push('working folder does not exist');
  if (platform === 'darwin') {
    try {
      const helper = resolveNodePtySpawnHelper(
        require.resolve('node-pty'),
        Object.keys(require.cache),
      );
      if (helper) parts.push(`launcher ${helper}: ${spawnHelperProblem(helper) ?? 'executable'}`);
    } catch {
      // Diagnostics only.
    }
  }
  return parts.length ? ` (${parts.join('; ')})` : '';
}

export function createPtyFactory(platform: NodeJS.Platform = process.platform): HostPtyFactory {
  return async (opts) => {
    let mod: { spawn: (file: string, args: string[], options: object) => HostPtyLike };
    try {
      const specifier = 'node-pty';
      mod = (await import(specifier)) as unknown as typeof mod;
    } catch (err) {
      throw new Error(
        'openPty requires the native module "node-pty" (install the server dependencies). ' +
          `Import failed: ${message(err)}`,
      );
    }
    try {
      prepareNodePtySpawnHelper(require.resolve('node-pty'), Object.keys(require.cache), platform);
    } catch (err) {
      ptyFailureLog.error(`[terminal] ${message(err)}`);
      throw err;
    }
    try {
      return mod.spawn(opts.command, opts.args, {
        cwd: opts.cwd,
        env: opts.env,
        cols: opts.cols,
        rows: opts.rows,
        name: opts.name,
      });
    } catch (err) {
      const wrapped = new Error(
        `Could not start terminal command ${opts.command} in ${opts.cwd}: ${message(err)}${spawnFailureDetail(opts.cwd, platform)}`,
      );
      ptyFailureLog.error(`[terminal] ${wrapped.message}`);
      throw wrapped;
    }
  };
}

export const defaultPtyFactory: HostPtyFactory = createPtyFactory();

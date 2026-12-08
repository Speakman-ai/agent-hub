/**
 * The dev server commands the person at this computer allowed, per Hub and
 * linked project.
 *
 * A Hub sends the command a desktop-run session's preview runs. Anyone who can
 * edit the Hub project's dev server settings could otherwise run any command
 * here, so the desktop asks the first time a command arrives for a linked
 * project and again whenever it or its folder changes. Only a hash of the
 * allowed command and folder is kept, in a file in the local data dir.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  DevServerCommandApproval,
  DevServerCommandPlace,
  DevServerRun,
} from './local-preview.js';

export interface DevServerApprovalAsk extends DevServerCommandPlace, DevServerRun {
  sessionId: string;
  droppedEnv: string[];
}

const keyOf = (p: DevServerCommandPlace) => `${p.hubUrl.replace(/\/+$/, '')}|${p.projectId}`;
const hashOf = (run: DevServerRun) =>
  createHash('sha256')
    .update(JSON.stringify({ command: run.command, cwd: run.cwd }))
    .digest('hex');

export function createDevServerCommandApproval(deps: {
  file: string;
  /** Ask the person; true when they allowed the command. */
  ask: (input: DevServerApprovalAsk) => Promise<boolean>;
  logger?: { warn: (m: string) => void };
}): DevServerCommandApproval {
  const logger = deps.logger ?? { warn: (m: string) => console.warn(m) };
  const read = (): Record<string, string> => {
    try {
      const v = JSON.parse(fs.readFileSync(deps.file, 'utf8')) as unknown;
      return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, string>) : {};
    } catch {
      return {};
    }
  };
  const write = (data: Record<string, string>) => {
    try {
      fs.mkdirSync(path.dirname(deps.file), { recursive: true });
      const tmp = `${deps.file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, deps.file);
    } catch (err) {
      logger.warn(`[dev-server-approval] could not save: ${(err as Error).message}`);
    }
  };
  // What the person allowed in this run, so an approval whose save failed
  // still holds until the app restarts instead of asking again on every start.
  const allowedHere = new Map<string, string>();
  return {
    isApproved: (place, run) => {
      const hash = hashOf(run);
      return allowedHere.get(keyOf(place)) === hash || read()[keyOf(place)] === hash;
    },
    async request(input) {
      const allowed = await deps.ask(input);
      if (allowed) {
        allowedHere.set(keyOf(input), hashOf(input));
        write({ ...read(), [keyOf(input)]: hashOf(input) });
      }
      return allowed;
    },
  };
}

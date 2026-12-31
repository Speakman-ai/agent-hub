/** The folders that grow with use of the Hub, for saying what fills a disk. */
import os from 'os';
import path from 'path';
import type { AppConfig } from './types.js';
import type { KnownFolder } from './disk-usage.js';
import { gitHostRootDir } from './git-host/repo-store.js';
import { sessionTmpStore } from './session-tmp-dir.js';
import { WORKSPACES_ROOT } from './workspaces-root.js';

export function hubFolders(
  config: Pick<AppConfig, 'dataDir' | 'projectsDir' | 'uploadsDir'>,
): KnownFolder[] {
  const inData = (name: string) => path.join(config.dataDir, name);
  return [
    { label: 'shared temp files', path: os.tmpdir() },
    { label: 'temp files of sessions', path: sessionTmpStore(config.dataDir) },
    { label: 'session worktrees', path: WORKSPACES_ROOT },
    { label: 'project folders', path: config.projectsDir },
    { label: 'uploads', path: config.uploadsDir },
    { label: 'session artifacts', path: inData('artifacts') },
    { label: 'browser screenshots', path: inData('browser-screenshots') },
    { label: 'background shell logs', path: inData('background-shells') },
    { label: 'hosted git repositories', path: gitHostRootDir(config.dataDir) },
    { label: 'checkouts for push checks', path: inData('push-ci') },
    { label: 'home folders of users', path: inData('per-user-creds') },
    { label: 'databases and other Hub data', path: config.dataDir },
  ];
}

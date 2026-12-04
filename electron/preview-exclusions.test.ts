import { describe, expect, it } from 'vitest';
import {
  DESKTOP_RUNNER_IPC_PREVIEW_EXCLUSIONS,
  parsePreviewExclusionsMessage,
} from '../shared/utils/desktopRunnerProtocol.js';
import { buildPreviewExclusionsMessage } from './preview-exclusions.js';

describe('buildPreviewExclusionsMessage', () => {
  it('names the editors, main, the server port and the editor dir, and parses on the server', () => {
    const msg = buildPreviewExclusionsMessage({
      editors: [{ pid: 4000, port: 60166, folder: '/w/app' }],
      mainPid: 321,
      serverPort: 3051,
      editorRootDir: '/u/Agent Hub/code-server',
    });
    expect(msg).toEqual({
      type: DESKTOP_RUNNER_IPC_PREVIEW_EXCLUSIONS,
      editors: [{ pid: 4000, port: 60166, folder: '/w/app' }],
      appPids: [321],
      appPorts: [3051],
      editorDirs: ['/u/Agent Hub/code-server'],
    });
    const { type: _type, ...rest } = msg;
    expect(parsePreviewExclusionsMessage(msg)).toEqual(rest);
  });

  it('sends no app port before the server listens', () => {
    expect(
      buildPreviewExclusionsMessage({
        editors: [],
        mainPid: 321,
        serverPort: null,
        editorRootDir: '/x',
      }).appPorts,
    ).toEqual([]);
  });
});

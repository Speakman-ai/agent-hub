/**
 * An agent workspace on disk, so "Agent workspaces" in Settings > Backup has
 * files to size and pack. No screen puts files there. The backup reads the
 * `workspaces` folder beside the data folder, which for this preview's image is
 * at the filesystem root and made in server/Dockerfile.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const AGENT_WORKSPACE_FILES: Record<string, string> = {
  'AGENTS.md': '# Workspace guide\n\nRead SOUL.md first, then the latest daily note.\n',
  'SOUL.md': '# SOUL\n\nSmall changes, each with a test.\n',
  'MEMORY.md': '# Memory\n\n- Cards keep their order after a drag between columns.\n',
  'memory/2026-12-01.md': '# 2026-12-01\n\n- Fixed the card order after a refresh.\n',
  'skills/demo/SKILL.md':
    '---\nname: demo\ndescription: Shows where a workspace skill lives.\n---\n\n# Demo\n',
};

/** In a session clone, which the backup leaves out. */
export const SKIPPED_WORKSPACE_FILE = 'session-fixture/NOTES.md';

export function seedFixtureAgentWorkspaces(opts: { dataDir: string; projectId: string }): void {
  const root = path.join(path.dirname(opts.dataDir), 'workspaces', opts.projectId);
  const files = {
    ...AGENT_WORKSPACE_FILES,
    [SKIPPED_WORKSPACE_FILE]: 'The backup skips session folders.\n',
  };
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(root, name);
    mkdirSync(path.dirname(file), { recursive: true });
    try {
      writeFileSync(file, text, { flag: 'wx' });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  }
}

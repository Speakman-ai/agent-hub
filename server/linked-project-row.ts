/**
 * The local row for a project added from a Hub: its data dir and one dev
 * agent, which runs this computer's Local sessions of the project. Board,
 * wiki and sessions stay on the Hub (see `hub-gateway.ts`).
 */
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { getProjectDataDir, resolveProjectSkillsDir } from './project-model.js';
import type { NewLinkedProjectRow } from './remote-project-link.js';
import type { Agent, Project } from './types.js';

const COLOR = '#6b7280';

export function buildLinkedProjectRow(row: NewLinkedProjectRow): Project {
  const dataDir = getProjectDataDir(row.id);
  const agent: Agent = {
    id: row.agentId || `${row.id}-dev`,
    name: `${row.name} Dev`,
    engine: row.engine,
    systemPrompt: `You work on ${row.name}. Edit files in the session folder.`,
    color: COLOR,
    heartbeat: { enabled: false, interval: '', prompt: '' },
    role: 'dev',
  };
  const project: Project = {
    id: row.id,
    name: row.name,
    cwd: row.cwd,
    ahw: dataDir,
    color: COLOR,
    agents: [agent],
  };
  mkdirSync(path.join(dataDir, 'agents', agent.id), { recursive: true });
  mkdirSync(path.join(dataDir, 'memory'), { recursive: true });
  mkdirSync(resolveProjectSkillsDir(project), { recursive: true });
  return project;
}

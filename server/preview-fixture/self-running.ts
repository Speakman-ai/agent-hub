/**
 * Two projects created with the self-running option, which no page offers yet:
 * one paused for good, and one where the option is off and a pause was kept.
 *
 * Through the routes, signed in as the Owner: only project creation stores the
 * option, and it refuses an agent's key.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createCheckout } from './bulk/create-hub.js';
import type { HubRequest } from './seed.js';

/** One epic per case that changes its ticket. */
const PAUSED_EPICS = [
  { name: 'Weekly summary', phase: 'Build', ticket: 'Send the weekly summary on Mondays' },
  { name: 'Start a ticket by hand', phase: 'Build', ticket: 'Add a footer to the start page' },
];

const PROJECTS = [
  {
    id: 'self-running-paused',
    name: 'Self-running (paused)',
    color: '#8B5CF6',
    icon: '⏸️',
    reason: 'Paused in the test data.',
    epics: PAUSED_EPICS,
    off: false,
  },
  {
    id: 'self-running-off',
    name: 'Self-running (turned off)',
    color: '#64748B',
    icon: '⏹️',
    reason: 'Paused before the option was turned off.',
    epics: [],
    off: true,
  },
];

/** Adds what is missing, so a container that restarts keeps what QA changed. */
export async function seedSelfRunningProjects(opts: {
  request: HubRequest;
  dataDir: string;
}): Promise<void> {
  async function send<T>(
    method: 'GET' | 'POST' | 'PATCH',
    url: string,
    json?: unknown,
  ): Promise<T> {
    const res = await opts.request(method, url, json === undefined ? undefined : { json });
    if (res.status !== 200 && res.status !== 201) {
      throw new Error(
        `Preview fixture: ${method} ${url} failed with ${res.status}: ${JSON.stringify(res.body)}`,
      );
    }
    return res.body as T;
  }
  type Listed = {
    id: string;
    agents: Array<{ id: string }>;
    autonomy?: { enabled: boolean; paused: boolean };
  };

  for (const { id, name, color, icon, reason, epics, off } of PROJECTS) {
    const base = `/api/projects/${id}`;
    let project = (await send<Listed[]>('GET', '/api/projects')).find((p) => p.id === id);
    if (!project) {
      const cwd = path.join(opts.dataDir, 'fixture-checkouts', id);
      if (!existsSync(path.join(cwd, '.git'))) createCheckout(cwd, name);
      project = await send<Listed>('POST', '/api/projects', {
        ...{ id, name, color, icon, cwd },
        // The stand-in agent runs nothing, so there is nothing to install.
        commands: { install: 'true' },
        autonomy: { level: 'self_running' },
      });
    }
    // Paused before there is anything to start. A pause needs the option on.
    if (project.autonomy?.enabled && !project.autonomy.paused) {
      await send('POST', `${base}/autonomy/pause`, { reason });
    }
    if (off && project.autonomy?.enabled) {
      await send('PATCH', base, { autonomy: { enabled: false } });
    }
    const agentId = `${id}-dev`;
    if (!project.agents.some((a) => a.id === agentId)) {
      await send('POST', '/api/agents', {
        ...{ id: agentId, projectId: id, name: 'Dev', role: 'dev', color },
        engine: 'claude-code',
        systemPrompt: `You are the engineer of ${name}.`,
      });
    }

    const known = await send<Array<{ name: string }>>('GET', `${base}/board/epics`);
    const { columns } = await send<{ columns: Array<{ id: string; name: string }> }>(
      'GET',
      `${base}/board`,
    );
    const columnId = columns.find((c) => c.name === 'To Do')?.id;
    for (const epic of epics) {
      if (known.some((e) => e.name === epic.name)) continue;
      const { id: epicId } = await send<{ id: string }>('POST', `${base}/board/epics`, {
        name: epic.name,
        color,
      });
      const { id: phaseId } = await send<{ id: string }>('POST', `${base}/board/phases`, {
        epicId,
        name: epic.phase,
      });
      await send('POST', `${base}/board/cards`, {
        ...{ title: epic.ticket, columnId, epicId, phaseId },
        description: 'A small change, only here to be started.',
        priority: 'medium',
      });
    }
  }
}

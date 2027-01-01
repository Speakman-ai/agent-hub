/**
 * Loads PREVIEW_FIXTURE into a running Hub through its public REST routes:
 * the project and its agents through the create routes, then the board, wiki
 * and sessions as one project transfer bundle. Going through the same routes
 * and importer users rely on means a schema change the importer absorbs needs
 * nothing here, and one it cannot absorb fails `preview-fixture.test.ts`.
 *
 * Safe to run on every boot: existing agents are kept and a bundle already
 * imported into the project is a no-op.
 */
import {
  TRANSFER_CONTENT_TYPE,
  TRANSFER_FORMAT,
  TRANSFER_VERSION,
  type RowKind,
  type TransferLine,
} from '../project-transfer.js';
import { PREVIEW_FIXTURE, type PreviewFixture } from './fixture.js';

export const PREVIEW_FIXTURE_BUNDLE_ID = 'agent-hub-preview-fixture';

export interface HubResponse {
  status: number;
  body: unknown;
}

export type HubRequest = (
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  body?: { json: unknown } | { ndjson: string },
  headers?: Record<string, string>,
) => Promise<HubResponse>;

export interface SeedOptions {
  request: HubRequest;
  /** Checkout the project points at. */
  cwd: string;
  fixture?: PreviewFixture;
  /** Overrides the fixture's project id (tests). */
  projectId?: string;
  now?: Date;
}

export interface SeedResult {
  projectId: string;
  createdProject: boolean;
  createdAgents: string[];
  importStatus: string;
}

type Row = Record<string, unknown>;

function sqliteTime(now: Date, minutesAgo: number): string {
  return new Date(now.getTime() - minutesAgo * 60_000).toISOString().replace('T', ' ').slice(0, 19);
}

export function fixtureAgentId(projectId: string, key: string): string {
  return `${projectId}-${key}`;
}

/**
 * The fixture as transfer bundle lines. Row ids are fixture keys; the importer
 * derives the real ids from them, so the same fixture always lands on the same
 * rows in a project.
 */
export function buildFixtureBundle(
  fixture: PreviewFixture,
  projectId: string,
  agentModels: Record<string, string>,
  now: Date,
  /** Hub user the sessions belong to; null when there is no login. */
  ownerUserId: string | null = null,
): TransferLine[] {
  const rows: Array<{ type: RowKind; row: Row; column?: string }> = [];
  const agentId = (key: string) => fixtureAgentId(projectId, key);
  const agentName = (key: string) => fixture.agents.find((a) => a.key === key)?.name ?? key;
  const at = (minutesAgo: number) => sqliteTime(now, minutesAgo);

  for (const [position, name] of ['To Do', 'In Progress', 'Review', 'Done'].entries()) {
    rows.push({ type: 'column', row: { name, position } });
  }
  for (const [position, epic] of fixture.epics.entries()) {
    rows.push({
      type: 'epic',
      row: {
        id: `epic:${epic.key}`,
        name: epic.name,
        description: epic.description,
        color: epic.color,
        state: epic.state,
        position,
      },
    });
  }
  const positions: Record<string, number> = {};
  for (const card of fixture.cards) {
    const position = (positions[card.column] = (positions[card.column] ?? -1) + 1);
    const created = at(card.minutesAgo);
    rows.push({
      type: 'card',
      column: card.column,
      row: {
        id: `card:${card.key}`,
        title: card.title,
        description: card.description,
        priority: card.priority,
        labels: card.labels?.join(',') ?? null,
        assignee: card.assignee ? agentName(card.assignee) : null,
        epic_id: card.epic ? `epic:${card.epic}` : null,
        session_id: card.session ? `session:${card.session}` : null,
        position,
        created_at: created,
        updated_at: created,
        ...(card.column === 'Done' ? { completed_at: created } : {}),
      },
    });
  }
  for (const card of fixture.cards) {
    for (const [i, comment] of (card.comments ?? []).entries()) {
      rows.push({
        type: 'card_comment',
        row: {
          id: `comment:${card.key}:${i}`,
          card_id: `card:${card.key}`,
          author: agentName(comment.author),
          content: comment.content,
          created_at: at(comment.minutesAgo),
        },
      });
    }
    for (const blocker of card.blockedBy ?? []) {
      rows.push({
        type: 'card_blocker',
        row: {
          id: `blocker:${card.key}:${blocker}`,
          card_id: `card:${card.key}`,
          blocked_by_card_id: `card:${blocker}`,
        },
      });
    }
  }
  for (const page of fixture.wiki) {
    const updated = at(page.minutesAgo);
    rows.push({
      type: 'wiki_page',
      row: {
        id: `wiki:${page.key}`,
        slug: page.slug,
        title: page.title,
        category: page.category,
        content: page.content,
        updated_by: 'user',
        created_at: updated,
        updated_at: updated,
      },
    });
  }
  for (const session of fixture.sessions) {
    const sessionId = `session:${session.key}`;
    const times = session.messages.map((m) => m.minutesAgo);
    rows.push({
      type: 'session',
      row: {
        id: sessionId,
        agent_id: agentId(session.agent),
        name: session.name,
        engine: 'claude-code',
        model: agentModels[session.agent] ?? null,
        use_worktree: 1,
        owner_user_id: ownerUserId,
        created_at: at(Math.max(...times)),
        updated_at: at(Math.min(...times)),
      },
    });
    for (const [i, message] of session.messages.entries()) {
      const messageId = `message:${session.key}:${i}`;
      rows.push({
        type: 'message',
        row: {
          id: messageId,
          session_id: sessionId,
          role: message.role,
          content: message.content,
          created_at: at(message.minutesAgo),
        },
      });
      let seq = 0;
      for (const [t, call] of (message.tools ?? []).entries()) {
        const toolUseId = `fixture-${session.key}-${i}-${t}`;
        for (const event of [
          { type: 'tool_use', id: toolUseId, tool: call.tool, input: call.input },
          { type: 'tool_result', toolUseId, output: call.output, isError: false },
        ]) {
          rows.push({
            type: 'message_event',
            row: {
              parent_id: messageId,
              seq: ++seq,
              event_type: event.type,
              payload: JSON.stringify(event),
              timestamp: at(message.minutesAgo),
            },
          });
        }
      }
    }
  }

  const counts: Partial<Record<RowKind, number>> = {};
  for (const r of rows) counts[r.type] = (counts[r.type] ?? 0) + 1;
  return [
    {
      type: 'header',
      format: TRANSFER_FORMAT,
      version: TRANSFER_VERSION,
      bundleId: PREVIEW_FIXTURE_BUNDLE_ID,
      sourceProjectId: projectId,
      exportedAt: now.toISOString(),
      agents: fixture.agents.map((a) => ({ id: agentId(a.key), name: a.name, role: a.role })),
      counts,
    },
    ...rows.map((r, i) => ({
      n: i + 1,
      type: r.type,
      row: r.row,
      ...(r.column ? { column: r.column } : {}),
    })),
    { type: 'end', bundleId: PREVIEW_FIXTURE_BUNDLE_ID, lines: rows.length + 1 },
  ];
}

function fail(step: string, res: HubResponse): never {
  throw new Error(
    `Preview fixture: ${step} failed with ${res.status}: ${JSON.stringify(res.body)}`,
  );
}

interface ProjectSummary {
  id: string;
  agents?: Array<{ id: string; model?: string | null }>;
}

async function findProject(request: HubRequest, id: string): Promise<ProjectSummary | null> {
  const res = await request('GET', '/api/projects');
  if (res.status !== 200 || !Array.isArray(res.body)) fail('listing projects', res);
  return (res.body as ProjectSummary[]).find((p) => p.id === id) ?? null;
}

export async function seedPreviewFixture(opts: SeedOptions): Promise<SeedResult> {
  const { request } = opts;
  const fixture = opts.fixture ?? PREVIEW_FIXTURE;
  const projectId = opts.projectId ?? fixture.project.id;
  const now = opts.now ?? new Date();

  let project = await findProject(request, projectId);
  const createdProject = !project;
  if (!project) {
    const res = await request('POST', '/api/projects', {
      json: { ...fixture.project, id: projectId, cwd: opts.cwd },
    });
    if (res.status !== 201) fail('creating the project', res);
  }

  const createdAgents: string[] = [];
  const existing = new Set((project?.agents ?? []).map((a) => a.id));
  for (const agent of fixture.agents) {
    const id = fixtureAgentId(projectId, agent.key);
    if (existing.has(id)) continue;
    const res = await request('POST', '/api/agents', {
      json: {
        id,
        projectId,
        name: agent.name,
        role: agent.role,
        color: agent.color,
        systemPrompt: agent.systemPrompt,
        engine: 'claude-code',
      },
    });
    if (res.status !== 201) fail(`creating agent ${id}`, res);
    createdAgents.push(id);
  }

  project = await findProject(request, projectId);
  const agentModels: Record<string, string> = {};
  for (const agent of fixture.agents) {
    const model = project?.agents?.find(
      (a) => a.id === fixtureAgentId(projectId, agent.key),
    )?.model;
    if (model) agentModels[agent.key] = model;
  }

  // People list only the sessions they own, so give them to the caller.
  const me = await request('GET', '/api/auth/me');
  const callerId = (me.body as { user?: { id?: unknown } | null } | null)?.user?.id;
  const ownerUserId = me.status === 200 && typeof callerId === 'string' ? callerId : null;

  const lines = buildFixtureBundle(fixture, projectId, agentModels, now, ownerUserId);
  const res = await request(
    'POST',
    `/api/projects/${encodeURIComponent(projectId)}/transfer/import`,
    { ndjson: lines.map((l) => JSON.stringify(l)).join('\n') + '\n' },
  );
  if (res.status !== 200) fail('importing the fixture bundle', res);
  const importStatus = String((res.body as { status?: unknown })?.status ?? '');
  return { projectId, createdProject, createdAgents, importStatus };
}

/** A HubRequest over fetch, for the server seeding itself after listen. */
export function fetchHubRequest(
  baseUrl: string,
  auth: { apiKey?: string; token?: string } = {},
): HubRequest {
  return async (method, path, body, extraHeaders) => {
    const headers: Record<string, string> = { ...extraHeaders };
    if (auth.token) headers.authorization = `Bearer ${auth.token}`;
    else if (auth.apiKey) headers['x-api-key'] = auth.apiKey;
    let payload: string | undefined;
    if (body && 'json' in body) {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(body.json);
    } else if (body) {
      headers['content-type'] = TRANSFER_CONTENT_TYPE;
      payload = body.ndjson;
    }
    const res = await fetch(`${baseUrl}${path}`, { method, headers, body: payload });
    const text = await res.text();
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    return { status: res.status, body: parsed };
  };
}

/**
 * Seed as the Owner provisioned from `AGENT_HUB_DEFAULT_USERNAME` and
 * `AGENT_HUB_DEFAULT_PASSWORD` when the Hub has a login, so the fixture's
 * sessions have an owner who can list them. The global key names no user.
 *
 * That Owner also gets a placeholder Claude login: with a login screen the Hub
 * refuses to start an agent for a user who has none. CLAUDE_BIN is the stand-in
 * CLI, which ignores it, and only an API key (not this token) is ever sent to
 * Anthropic by the Hub itself.
 */
export async function previewFixtureRequest(opts: {
  baseUrl: string;
  apiKey?: string;
  /** True in single-tenant local mode, where there is no login. */
  localMode: boolean;
  env?: NodeJS.ProcessEnv;
}): Promise<HubRequest> {
  const env = opts.env ?? process.env;
  const base = fetchHubRequest(opts.baseUrl, { apiKey: opts.apiKey });
  const username = env.AGENT_HUB_DEFAULT_USERNAME;
  const password = env.AGENT_HUB_DEFAULT_PASSWORD;
  if (opts.localMode || !username || !password) return base;
  const res = await base('POST', '/api/auth/login', { json: { username, password } });
  const token = (res.body as { token?: unknown } | null)?.token;
  if (res.status !== 200 || typeof token !== 'string') {
    // Not `fail`: its message would carry the response body.
    throw new Error(`Preview fixture: signing in failed with ${res.status}`);
  }
  const request = fetchHubRequest(opts.baseUrl, { token });
  const auth = await request('PUT', '/api/auth/me/claude-auth', {
    json: { claudeCodeOAuthToken: 'preview-stand-in' },
  });
  if (auth.status !== 200) throw new Error(`Preview fixture: Claude login ${auth.status}`);
  return request;
}

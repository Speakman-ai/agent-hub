/**
 * The wrappers the Server Agent uses to manage a session the user names:
 * `sessions.sh set-mode|cancel` and `finalize.sh readiness|start`. Each takes
 * an explicit session id (not `AGENT_HUB_SESSION_ID`), and `finalize.sh
 * start` reads readiness first and refuses to start a session that is not
 * ready. A local HTTP server records the calls; nothing reaches a real Hub.
 */
import { spawn } from 'child_process';
import http from 'http';
import type { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { describe, it, expect } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPTS = path.join(__dirname, 'default-skills', 'agent-hub', 'scripts');

interface Call {
  method: string;
  url: string;
  body: string;
}

function run(script: string, args: string[], baseUrl = 'http://127.0.0.1:9') {
  return new Promise<{ status: number | null; stdout: string; stderr: string }>(
    (resolve, reject) => {
      const child = spawn('bash', [path.join(SCRIPTS, script), ...args], {
        env: {
          PATH: process.env.PATH || '',
          HOME: os.tmpdir(),
          AGENT_HUB_URL: baseUrl,
          AGENT_HUB_API_KEY: 'test-key',
          // The caller's own session: the wrappers must not act on it.
          AGENT_HUB_SESSION_ID: 'hub-assistant-session',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (c) => (stdout += c));
      child.stderr.on('data', (c) => (stderr += c));
      child.on('error', reject);
      child.on('close', (status) => resolve({ status, stdout, stderr }));
    },
  );
}

async function withServer(
  respond: (call: Call) => { status?: number; body: unknown },
  fn: (baseUrl: string, calls: Call[]) => Promise<void>,
) {
  const calls: Call[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const call = { method: req.method || '', url: req.url || '', body };
      calls.push(call);
      const out = respond(call);
      res.statusCode = out.status ?? 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(out.body));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

const readiness = (ready: boolean, extra: Record<string, unknown> = {}) => ({
  sessionId: 'sess-9',
  projectId: 'agent-hub',
  ready,
  blockers: ready
    ? []
    : [{ code: 'uncommitted_changes', message: 'The worktree has uncommitted changes.' }],
  branch: 'feature/x',
  baseBranch: 'main',
  finalizeAutomation: 'manual',
  turnRunning: false,
  latestRun: null,
  ...extra,
});

describe('sessions.sh set-mode', () => {
  it.each(['manual', 'review', 'push', 'merge'])(
    'sends one PATCH with level %s and chat mode, to the named session',
    async (level) => {
      await withServer(
        () => ({ body: { id: 'sess-9' } }),
        async (base, calls) => {
          const r = await run('sessions.sh', ['set-mode', 'sess-9', level], base);
          expect(r.status).toBe(0);
          expect(calls).toHaveLength(1);
          expect(calls[0]!.method).toBe('PATCH');
          expect(calls[0]!.url).toBe('/api/sessions/sess-9');
          expect(JSON.parse(calls[0]!.body)).toEqual({
            session_mode: 'chat',
            finalize_automation: level,
          });
        },
      );
    },
  );

  it('switches to Consult', async () => {
    await withServer(
      () => ({ body: {} }),
      async (base, calls) => {
        expect((await run('sessions.sh', ['set-mode', 'sess-9', 'consult'], base)).status).toBe(0);
        expect(JSON.parse(calls[0]!.body)).toEqual({ session_mode: 'consult' });
      },
    );
  });

  it('refuses an unknown level or a malformed session id without calling the Hub', async () => {
    const bad = await run('sessions.sh', ['set-mode', 'sess-9', 'yolo']);
    expect(bad.status).toBe(2);
    expect(bad.stderr).toContain('manual, review, push, merge, consult');
    const path = await run('sessions.sh', ['set-mode', '../../api/x', 'manual']);
    expect(path.status).toBe(2);
    expect(path.stderr).toContain('invalid session id');
  });
});

describe('sessions.sh cancel', () => {
  it('POSTs the cancel route for the named session', async () => {
    await withServer(
      () => ({ body: { ok: true, sessionId: 'sess-9', wasRunning: true } }),
      async (base, calls) => {
        const r = await run('sessions.sh', ['cancel', 'sess-9'], base);
        expect(r.status).toBe(0);
        expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
          'POST /api/sessions/sess-9/cancel',
        ]);
        expect(r.stdout).toContain('"wasRunning":true');
      },
    );
  });

  it('fails when the Hub refuses (not the owner)', async () => {
    await withServer(
      () => ({ status: 404, body: { error: 'Session not found' } }),
      async (base) => {
        const r = await run('sessions.sh', ['cancel', 'sess-9'], base);
        expect(r.status).not.toBe(0);
      },
    );
  });
});

describe('finalize.sh readiness', () => {
  it('prints blockers and exits 3 when not ready', async () => {
    await withServer(
      () => ({ body: readiness(false) }),
      async (base, calls) => {
        const r = await run('finalize.sh', ['readiness', 'sess-9'], base);
        expect(r.status).toBe(3);
        expect(r.stdout).toContain('NOT READY');
        expect(r.stdout).toContain('uncommitted_changes');
        expect(calls[0]!.url).toBe('/api/sessions/sess-9/finalize-readiness');
      },
    );
  });
});

describe('finalize.sh start', () => {
  it('refuses a session that is not ready, without starting Finalize', async () => {
    await withServer(
      () => ({ body: readiness(false) }),
      async (base, calls) => {
        const r = await run('finalize.sh', ['start', 'sess-9'], base);
        expect(r.status).toBe(3);
        expect(r.stderr).toContain('Not starting Finalize');
        expect(calls.every((c) => c.method === 'GET')).toBe(true);
      },
    );
  });

  it("starts Finalize in the session's project with the chosen mode when ready", async () => {
    await withServer(
      (call) =>
        call.method === 'GET'
          ? { body: readiness(true) }
          : { body: { run_id: 'run-1', status: 'queued' } },
      async (base, calls) => {
        const r = await run('finalize.sh', ['start', 'sess-9', '--mode', 'checks'], base);
        expect(r.status).toBe(0);
        expect(r.stdout).toContain('READY');
        expect(r.stdout).not.toContain('projectId=');
        expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
          'GET /api/sessions/sess-9/finalize-readiness',
          'POST /api/projects/agent-hub/sessions/sess-9/finalize',
        ]);
        expect(JSON.parse(calls[1]!.body)).toEqual({ mode: 'checks' });
      },
    );
  });

  it('rejects an unknown mode before any call', async () => {
    const r = await run('finalize.sh', ['start', 'sess-9', '--mode', 'ship']);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('full, checks, review');
  });
});

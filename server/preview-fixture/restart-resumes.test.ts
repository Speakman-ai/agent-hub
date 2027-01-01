import type supertest from 'supertest';
import { clearBootResumePending, isBootResumePending } from '../boot-resume-pending.js';
import { getDb, getStmts } from '../db.js';
import { getRestartResume } from '../restart-resumes.js';
import { TRANSFER_CONTENT_TYPE } from '../project-transfer.js';
import { getRequest } from '../test/helpers.js';
import type { MessageRow, RouteDeps, SessionRow } from '../types.js';
import { RESTART_SESSIONS, seedFixtureRestartResumes } from './restart-resumes.js';
import type { HubRequest } from './seed.js';

let api: supertest.Agent;
const request: HubRequest = async (method, url, body) => {
  let req = api[method.toLowerCase() as 'get' | 'post' | 'put' | 'patch'](url);
  if (body && 'json' in body) req = req.send(body.json as object);
  else if (body) req = req.set('content-type', TRANSFER_CONTENT_TYPE).send(body.ndjson);
  const res = await req;
  return { status: res.status, body: res.body };
};

beforeAll(async () => {
  api = await getRequest();
}, 60_000);

it('leaves every interrupted state to the startup recovery, once', async () => {
  const projectId = `preview-restart-${Date.now()}`;
  const stmts = getStmts();
  // No run starts: the project is unknown to these deps, so a kickoff declines.
  const routeDeps = { stmts, broadcast: () => {}, findProject: () => null } as unknown as RouteDeps;
  const seed = () =>
    seedFixtureRestartResumes({
      ...{ request, projectId, routeDeps },
      saveErrorMessage: (sessionId, id, _engine, _model, text) => {
        const none = [null, null, null];
        stmts.addMessage.run(id, sessionId, 'assistant', text, ...none, ...none, null);
        return text;
      },
      resumeDeps: {
        ...{ stmts, broadcast: () => {}, drainQueue: () => {}, isTurnRunning: () => false },
        ...{ handleChat: async () => {}, autoStartFinalize: async () => {} },
        ...{ restartFinalizeRun: async () => {}, noteFinalizeNotRestarted: () => {} },
        // The resumes are judged here before they would run.
        delayMs: 2 ** 30,
      },
    });
  await seed();

  const sessionOf = (name: string): SessionRow =>
    getDb()
      .prepare('SELECT * FROM sessions WHERE agent_id = ? AND name = ?')
      .get(`${projectId}-dev`, name) as SessionRow;
  const state = Object.fromEntries(
    Object.entries(RESTART_SESSIONS).map(([kind, name]) => {
      const { id } = sessionOf(name);
      const pending = isBootResumePending(id);
      clearBootResumePending(id);
      return [kind, [getRestartResume(stmts, id)?.state ?? null, pending]];
    }),
  );
  expect(state).toEqual({
    openChanges: ['waiting', true],
    committed: ['waiting', true],
    inReview: [null, false],
    inChecks: [null, false],
    cutOff: ['waiting', true],
    pushed: [null, false],
    notResumable: ['gave_up', false],
    twice: ['waiting', true],
    laterTurn: [null, false],
  });
  const cutOff = getRestartResume(stmts, sessionOf(RESTART_SESSIONS.cutOff).id)!;
  expect(cutOff.content).toContain('The page shows yesterday when the clock passes midnight.');
  const messages = stmts.getMessages.all(sessionOf(RESTART_SESSIONS.notResumable).id);
  expect((messages as MessageRow[]).at(-1)!.content).toContain('could not be resumed');

  const count = () => getDb().prepare('SELECT COUNT(*) AS n FROM messages').get();
  const before = count();
  await seed();
  expect(count()).toEqual(before);
}, 120_000);

import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type supertest from 'supertest';
import { getRequest } from '../test/helpers.js';
import { getDb, getStmts } from '../db.js';
import { findProject } from '../project-model.js';
import { TRANSFER_CONTENT_TYPE } from '../project-transfer.js';

import {
  MAX_FORWARD_CORRECTIONS,
  buildForwardRefusalObservation,
  postedForwardRefusal,
} from '../session-forward-check.js';
import type { SessionRow } from '../types.js';
import {
  extractForwardBlocks,
  type ExtractedForward,
} from '../../shared/utils/extractForwardBlocks.js';
import { seedFixtureForwardCards } from './forward-cards.js';
import { fixtureAgentId, seedPreviewFixture, type HubRequest } from './seed.js';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fake-agent-cli.sh');
const PROJECT = 'agent-hub';
let request: supertest.Agent;

/** What the stand-in replies to a prompt. */
function reply(prompt: string): { text: string; forwards: ExtractedForward[] } {
  const out = execFileSync(CLI, ['--print', '--', prompt], { input: '', encoding: 'utf8' });
  const result = out
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { type: string; result?: string })
    .find((e) => e.type === 'result');
  const text = result?.result ?? '';
  return { text, forwards: extractForwardBlocks(text).forwards };
}

function session(name = 'Keep card order after a drag'): SessionRow {
  const row = getDb()
    .prepare('SELECT * FROM sessions WHERE agent_id = ? AND name = ?')
    .get(fixtureAgentId(PROJECT, 'dev'), name) as SessionRow;
  return row;
}

function refusal(forward: ExtractedForward, callingSession: SessionRow): string | null {
  return (
    postedForwardRefusal(
      {
        stmts: getStmts(),
        getProjects: () => [findProject(PROJECT)!],
        canUseProject: () => true,
      },
      { forward, callingSession, chatProject: findProject(PROJECT)! },
    )?.error ?? null
  );
}

/** Replies of one turn, continued the way the Hub does after a refusal. */
function turn(prompt: string, from: SessionRow): Array<{ name: string; reason: string | null }[]> {
  const replies = [];
  let next = prompt;
  for (let i = 0; i <= MAX_FORWARD_CORRECTIONS; i++) {
    const cards = reply(next).forwards.map((f) => ({ name: f.name, reason: refusal(f, from) }));
    replies.push(cards);
    const refused = cards.flatMap((c) => (c.reason ? [{ name: c.name, reason: c.reason }] : []));
    if (refused.length === 0) break;
    next = `${buildForwardRefusalObservation(refused)}\n\nContinue your previous answer.`;
  }
  return replies;
}

beforeAll(async () => {
  request = await getRequest();
  const hub: HubRequest = async (method, url, body) => {
    let req = request[method.toLowerCase() as 'get' | 'post' | 'put' | 'patch'](url);
    if (body && 'json' in body) req = req.send(body.json as object);
    else if (body) req = req.set('content-type', TRANSFER_CONTENT_TYPE).send(body.ndjson);
    const res = await req;
    return { status: res.status, body: res.body };
  };
  await seedPreviewFixture({ request: hub, cwd: '/tmp' });
  seedFixtureForwardCards(PROJECT);
}, 60_000);

describe('scripted forward cards in the preview', () => {
  const ghost = expect.stringContaining('no-such-agent');

  it('answers an ordinary chat with good, bad and corrected cards', () => {
    const chat = session();
    expect(turn('forward to unknown agent', chat)).toEqual([
      [{ name: 'Bad agent card', reason: ghost }],
      [],
    ]);
    expect(turn('forward a valid task', chat)).toEqual([[{ name: 'Valid card', reason: null }]]);
    expect(turn('forward then correct', chat)).toEqual([
      [{ name: 'First try', reason: ghost }],
      [{ name: 'Corrected card', reason: null }],
    ]);
    expect(turn('forward one good one bad', chat)).toEqual([
      [
        { name: 'Good card', reason: null },
        { name: 'Bad card', reason: ghost },
      ],
      [],
    ]);
    const wrong = [{ name: 'Still wrong', reason: ghost }];
    expect(turn('always forward badly', chat)).toEqual([wrong, wrong, wrong]);
    expect(reply('hello').text).toContain('preview stand-in agent');
  }, 60_000);

  it('gives the seeded epic manager a ticket on its epic and one outside it', () => {
    const manager = session('Epic manager: Forward card checks');
    expect(turn('forward without card id', manager)).toEqual([
      [{ name: 'No card id', reason: expect.stringContaining('names no kanban card') }],
      [],
    ]);
    expect(turn('forward wrong ticket', manager)).toEqual([
      [
        {
          name: 'Wrong ticket',
          reason: expect.stringMatching(/^Card \S+ is not on epic "Forward card checks"$/),
        },
      ],
      [],
    ]);
    expect(turn('forward right ticket', manager)).toEqual([
      [{ name: 'Right ticket', reason: null }],
    ]);
    // The outside card exists, so it is refused for its epic, not for a stale id.
    const [wrong] = reply('forward wrong ticket').forwards;
    expect(getStmts().getKanbanCard.get(wrong.cardId)).toBeTruthy();
  }, 60_000);
});

/**
 * The planning turn of a product owner in the preview, where no model runs.
 * `fake-agent-cli.sh` hands it the prompt on stdin. It plans through the same API a real
 * agent uses: cards from production and security scans first, then one feature, with a written case that names a
 * measure of the goals. Prints one sentence for the chat.
 */
import { readFileSync } from 'node:fs';

const prompt = readFileSync(0, 'utf8');
const { AGENT_HUB_URL = 'http://127.0.0.1:3051', AGENT_HUB_API_KEY = '' } = process.env;
const project = /PUT \/api\/projects\/([^/\s]+)\/product-owner\/plan/.exec(prompt)?.[1];

async function call(method, path, body) {
  const res = await fetch(`${AGENT_HUB_URL.replace(/\/+$/, '')}/api/projects/${project}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      'x-api-key': AGENT_HUB_API_KEY,
      'x-agent-hub-session-id': process.env.AGENT_HUB_SESSION_ID ?? '',
    },
    ...(body && { body: JSON.stringify(body) }),
  });
  const answer = await res.json();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${JSON.stringify(answer)}`);
  return answer;
}

const section = (title) => (prompt.split(`\n### ${title}\n`)[1] ?? '').split(/\n##+ /)[0].trim();
const ACCEPTANCE = '## Acceptance criteria\n\n- It works in the browser\n- A test covers it';

async function plan() {
  const signals = section('Open problems in production')
    .split('\n')
    .filter((line) => !line.includes('somebody works on it already'))
    .flatMap((line) => /^- card `([^`]+)`/.exec(line)?.[1] ?? [])
    .concat(
      [...section('Open security findings').matchAll(/card `([^`]+)` has to be in this epic/g)].map(
        (m) => m[1],
      ),
    );
  const setup = [...prompt.matchAll(/repairs "([^"\n]+)" names `setup:([a-z0-9_]+)`/g)].map(
    ([, label, id]) => ({ id, label }),
  );
  const measure = /^- `([^`]+)` (.+?) \(/m.exec(section('Goals and their measures'));

  const { columns, cards } = await call('GET', '/board');
  const columnId = columns.find((c) => c.name === 'To Do').id;
  const known = /An earlier attempt made the epic `([^`]+)`/.exec(prompt)?.[1];
  const epicId =
    known ??
    (
      await call('POST', '/board/epics', {
        name: 'Find an order by its number',
        description:
          'A search field above the list of orders, for people who know the number.\n\n**Out of scope**\n\n- Search by name',
      })
    ).id;
  if (!known) {
    await call('POST', '/board/spec-items', {
      ...{ epicId, tag: 'search', title: 'Where does it search?', status: 'chosen' },
      decision: 'In the list that is loaded already: it is short.',
    });
    if (signals.length + setup.length > 0) {
      const repairs = await call('POST', '/board/phases', { epicId, name: 'Repairs' });
      for (const id of signals) {
        const card = (cards ?? columns.flatMap((c) => c.cards ?? [])).find((c) => c.id === id);
        await call('PUT', `/board/cards/${id}`, {
          ...{ epicId, phaseId: repairs.id },
          description: `${card?.description ?? ''}\n\n${ACCEPTANCE}`,
        });
      }
      for (const { id, label } of setup) {
        // What a part of the platform has to be stands under its name among the rules.
        const rules = section(label);
        await call('POST', '/board/cards', {
          ...{ title: label, columnId, epicId, phaseId: repairs.id },
          description: `${rules && `${rules}\n\n`}${ACCEPTANCE}\n- setup:${id}`,
        });
      }
    }
    const build = await call('POST', '/board/phases', { epicId, name: 'Search' });
    await call('POST', '/board/cards', {
      ...{ title: 'Search the orders by number', columnId, epicId, phaseId: build.id },
      description: `In \`src/orders.js\`.\n\n${ACCEPTANCE}`,
    });
  }
  await call('PUT', '/product-owner/plan', {
    goal: 'An order is found in under a minute.',
    measureId: measure?.[1] ?? null,
    direction: measure ? 'up' : null,
    why: 'People who call ask for one order, and the list is long by now.',
    alternatives: 'Sorting the list by name. It helps less when only the number is known.',
    notDoing: 'No search by name and no saved searches.',
    boundary: 'It only finds orders. Nothing here takes money or keeps books.',
    leftOut: [],
  });
  return 'I planned the epic Find an order by its number and handed in why.';
}

process.stdout.write(
  await plan().catch(
    (err) => `The plan could not be written: ${err.message.replace(/["\\\n]/g, ' ')}`,
  ),
);

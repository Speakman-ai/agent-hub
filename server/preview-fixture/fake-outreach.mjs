/**
 * The turn of an outreach agent in the preview, where no model runs. `fake-agent-cli.sh`
 * hands it the prompt on stdin. In the projects made for it it writes one draft of each
 * kind and proposes a page, and elsewhere it says that there is nothing to write. Prints the
 * reply, escaped for a JSON string.
 */
import { readFileSync } from 'node:fs';

const prompt = readFileSync(0, 'utf8');
const link = /^The app is at (https:\/\/[^\s/]+)\./m.exec(prompt)?.[1];
const act = (op, input) => ({ tool: 'outreach', op, input });
const drafts = [
  act('draft', {
    kind: 'community_post',
    target: 'Van Life Traders',
    url: 'https://vantraders.example/c/tools',
    reason: 'They compare how they plan the day before a market.',
    text: `How do you sort the boxes the evening before? We print one list per van, by stop, and it saves us half an hour. The page that makes it is open to everybody: ${link}/`,
    rules: {
      quotes: ['Show your own tools in the Friday thread only.'],
      url: 'https://vantraders.example/rules',
    },
  }),
  act('draft', {
    kind: 'message',
    target: 'Nora Field',
    address: 'nora@stallnews.example',
    sourceUrl: 'https://stallnews.example/contact',
    reason: 'She edits the tools page of a magazine for traders and asks readers for tips.',
    subject: 'A tip for your tools page',
    text: `Hello Nora, your tools page asks for tips. Our app lists the orders for tomorrow by stop: ${link}/`,
  }),
  act('draft', {
    kind: 'directory',
    target: 'Trader Tools',
    url: 'https://tradertools.example/submit',
    reason: 'It lists tools by trade and has none for orders yet.',
    fields: [
      { selector: '#name', label: 'Name', value: 'Stall Orders' },
      { selector: '#url', label: 'Website', value: `${link}/` },
      { selector: '#email', label: 'Contact', value: '{{contact_email}}' },
    ],
    submit: '#submit',
  }),
  act('draft', {
    kind: 'announcement',
    target: 'Signed-up users',
    reason: 'The epic that just shipped is what most of them asked for.',
    subject: 'The list of stops is here',
    text: `You can print the list of stops now: ${link}/`,
  }),
  act('page', {
    title: 'Orders for market traders',
    why: 'People search for a way to keep market orders, and the site has no page that says it.',
    outline: 'What the app does, for whom it is, and what it costs.',
  }),
];
const own = prompt.startsWith('# Write outreach drafts for Self-running (outreach,') && link;
const actions = own ? drafts : [act('nothing', { reason: 'Nobody new to write to was found.' })];
const reply = `Here is what I found. <agenthub:react>${JSON.stringify({ actions })}</agenthub:react>`;
process.stdout.write(JSON.stringify(reply).slice(1, -1));

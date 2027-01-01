/**
 * The directories of the outreach preview projects: small forms on this machine, filled in
 * by the Hub's own browser. What a draft is aimed at, such as `https://tools.example/submit`,
 * is shown as it is and only looked up here.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { submitDirectoryEntry, type DirectoryEntry } from '../outreach-directory.js';
import type { OutreachPlatform } from '../outreach-platform.js';

const page = (body: string): string =>
  `<!doctype html><html><head><title>Directory</title></head><body>${body}</body></html>`;
const field = (id: string, label: string, type = 'text') =>
  `<p><label for="${id}">${label}</label><br><input id="${id}" name="${id}" type="${type}" required></p>`;
const TOOL = `${field('name', 'Name of the tool')}${field('url', 'Website', 'url')}`;
const SUBMIT = '<button id="submit">Submit</button>';
const form = (inside: string) => page(`<form method="post"><h1>Add a tool</h1>${inside}</form>`);
const THANKS = {
  status: 200,
  body: page('<p>Thank you. We look at every entry within a week.</p>'),
};

interface Directory {
  form: string;
  answer: { status: number; body: string };
}
const ACCEPTS: Directory = {
  form: form(`${TOOL}${field('email', 'Contact email', 'email')}${SUBMIT}`),
  answer: THANKS,
};
/** By the name of the host in the draft. */
const DIRECTORIES: Record<string, Directory> = {
  'rejects.tools.example': {
    ...ACCEPTS,
    answer: { status: 422, body: page('<p>This entry was not accepted.</p>') },
  },
  // The draft calls #n "Contact".
  'phone.tools.example': {
    form: form(`${TOOL}${field('n', 'Phone', 'tel')}${SUBMIT}`),
    answer: THANKS,
  },
  'preview.tools.example': {
    form: form(
      `${TOOL}${field('email', 'Contact email', 'email')}<button id="submit" type="button" onclick="document.getElementById('shown').textContent='This is how it will look.'">Preview</button><p id="shown"></p>`,
    ),
    answer: THANKS,
  },
};

let base: Promise<string> | null = null;
function serve(): Promise<string> {
  base ??= new Promise((resolve, reject) => {
    const server: Server = createServer((req, res) => {
      const directory = DIRECTORIES[(req.url ?? '').slice(1)] ?? ACCEPTS;
      req.resume();
      res.setHeader('content-type', 'text/html; charset=utf-8');
      if (req.method !== 'POST') return void res.end(directory.form);
      res.writeHead(directory.answer.status).end(directory.answer.body);
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.unref();
      resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    });
  });
  return base;
}

export const submitToStandIn: OutreachPlatform['submitEntry'] = async (entry: DirectoryEntry) => {
  const origin = await serve();
  const url = `${origin}/${new URL(entry.url).hostname}`;
  return submitDirectoryEntry({ ...entry, url }, { allowOrigins: [origin] });
};

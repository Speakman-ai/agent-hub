import express from 'express';
import fs from 'fs';
import path from 'path';

const app = express();
const BASE = '/srv/files';

app.get('/file', (req, res) => {
  const name = req.query.name as string;
  // ruleid: js-path-traversal-request-path
  const text = fs.readFileSync(path.join(BASE, name), 'utf8');
  // ruleid: js-path-traversal-request-path
  res.sendFile(path.join(BASE, req.params.file));
  // basename keeps `..`, so this still reaches the parent directory.
  // ruleid: js-path-traversal-request-path
  fs.rmSync(path.join(BASE, path.basename(name)), { recursive: true });
  // encodeURIComponent keeps `..` too.
  // ruleid: js-path-traversal-request-path
  fs.readdirSync(path.join(BASE, encodeURIComponent(name)));
  // ok: js-path-traversal-request-path
  res.sendFile(req.params.file, { root: BASE });
  // ok: js-path-traversal-request-path
  const fixed = fs.readFileSync(path.join(BASE, 'index.html'), 'utf8');
  res.send(text + fixed);
});

// Checks the rule cannot prove are containment are reported; triage
// dismisses the ones that hold.
app.get('/helper/:id', (req, res) => {
  const target = path.join(BASE, req.params.id);
  if (!isInside(BASE, target)) return res.status(400).end();
  // ruleid: js-path-traversal-request-path
  return res.send(fs.readFileSync(target, 'utf8'));
});

app.get('/sibling-prefix', (req, res) => {
  // `../files-private/secret` resolves under /srv/files-private and passes.
  const p = path.resolve('/srv/files', req.query.name as string);
  if (!p.startsWith('/srv/files')) return res.status(400).end();
  // ruleid: js-path-traversal-request-path
  return res.send(fs.readFileSync(p));
});

app.get('/boundary/:name', (req, res) => {
  const p = path.resolve(BASE, req.params.name);
  if (!p.startsWith(BASE + path.sep)) throw new Error('outside');
  // ruleid: js-path-traversal-request-path
  return res.send(fs.readFileSync(p));
});

app.get('/ignored-prefix', (req, res) => {
  const p = req.query.path as string;
  p.startsWith('/srv/files');
  // ruleid: js-path-traversal-request-path
  return res.send(fs.readFileSync(p));
});

app.get('/range-regex', (req, res) => {
  // [--0] spans '-', '.', '/' and '0', so '../../' passes.
  const p = req.query.path as string;
  if (!/^[--0]+$/.test(p)) return res.status(400).end();
  // ruleid: js-path-traversal-request-path
  return res.send(fs.readFileSync(path.join(BASE, p)));
});

app.get('/multiline-regex', (req, res) => {
  const p = req.query.path as string;
  if (!/^\w+$/m.test(p)) return res.status(400).end();
  // ruleid: js-path-traversal-request-path
  return res.send(fs.readFileSync(path.join(BASE, p)));
});

app.get('/swallowed', (req, res) => {
  const p = req.query.path as string;
  try {
    assertInside(BASE, p);
  } catch {
    // ignored
  }
  // ruleid: js-path-traversal-request-path
  return res.send(fs.readFileSync(p));
});

app.get('/attachment/:id', async (req, res) => {
  const chat = { media: { download: async (o: { name: string }) => o } };
  // ok: js-path-traversal-request-path
  res.json(await chat.media.download({ name: req.params.id }));
});

function isInside(base: string, candidate: string) {
  return candidate.startsWith(base);
}

function assertInside(base: string, candidate: string) {
  if (!candidate.startsWith(base)) throw new Error('outside');
}

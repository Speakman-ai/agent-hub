import axios from 'axios';
import express from 'express';

const app = express();

app.get('/proxy', async (req, res) => {
  // ruleid: js-ssrf-request-url
  const a = await fetch(req.query.url as string);
  const target = `${req.body.host}/status`;
  // ruleid: js-ssrf-request-url
  const b = await axios.get(target);
  // ok: js-ssrf-request-url
  const c = await fetch('https://api.example.com/status');
  // An encoded hostname is still attacker-chosen: 127.0.0.1 encodes to itself.
  // ruleid: js-ssrf-request-url
  const d = await fetch(`http://${encodeURIComponent(String(req.query.host))}/admin`);
  // ruleid: js-ssrf-request-url
  const e = await fetch(`https://api.example.com/users/${encodeURIComponent(String(req.params.id))}`);
  res.json({ a, b, c, d, e });
});

app.get('/session/:id', (req, res) => {
  const stmts = { getSession: { get: (id: string) => ({ id }) } };
  // ok: js-ssrf-request-url
  res.json(stmts.getSession.get(req.params.id));
});

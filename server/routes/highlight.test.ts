import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { MAPPED_LANGUAGES, fromWireLines } from '../../shared/codeLanguage.js';
import hljs from 'highlight.js';
import createHighlightRoutes from './highlight.js';

const app = express();
app.use(express.json({ limit: '2mb' }));
app.use(createHighlightRoutes());

describe('POST /api/highlight', () => {
  it('returns each block split into colored lines', async () => {
    const res = await request(app)
      .post('/api/highlight')
      .send({ language: 'typescript', blocks: ['/* a\nb */ const x = "y";', 'let z'] });
    expect(res.status).toBe(200);
    expect(res.body.language).toBe('typescript');
    const [first, second] = res.body.blocks.map(fromWireLines);
    expect(first[1][0]).toEqual({ text: 'b */', classes: ['hljs-comment'] });
    expect(first[1]).toContainEqual({ text: 'const', classes: ['hljs-keyword'] });
    expect(second[0][0]).toEqual({ text: 'let', classes: ['hljs-keyword'] });
  });

  it('answers plain text for an unknown language and for a minified line', async () => {
    const res = await request(app)
      .post('/api/highlight')
      .send({ language: 'constructor', blocks: ['const a'] });
    expect(res.body).toEqual({ language: 'plaintext', blocks: [[[['const a', '']]]] });
    const minified = `const a=1;${'x'.repeat(2000)}`;
    const min = await request(app)
      .post('/api/highlight')
      .send({ language: 'javascript', blocks: [minified] });
    expect(min.body.blocks).toEqual([[[[minified, '']]]]);
  });

  it('refuses malformed and oversized requests', async () => {
    expect((await request(app).post('/api/highlight').send({ language: 'ts' })).status).toBe(400);
    const big = await request(app)
      .post('/api/highlight')
      .send({ language: 'typescript', blocks: ['a\n'.repeat(160_000)] });
    expect(big.status).toBe(413);
  });

  it('knows every language the shared path map can name', () => {
    expect(MAPPED_LANGUAGES.filter((l) => !hljs.getLanguage(l))).toEqual([]);
  });
});

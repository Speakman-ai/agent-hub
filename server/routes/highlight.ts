/**
 *   POST /api/highlight   color code blocks by language for clients that ship no grammars
 *
 * The mobile app shows read-only diffs and files; a phone app ships as one
 * bundle, so instead of carrying every highlight.js grammar it sends the code
 * here and renders the returned runs.
 */
import { Router, type Request, type Response } from 'express';
import hljs from 'highlight.js';
import {
  HIGHLIGHT_LIMITS,
  PLAIN_LANGUAGE,
  toWireLines,
  tokensByLine,
  tokensFromHljsHtml,
  type SyntaxToken,
} from '../../shared/codeLanguage.js';
import { registerPath, z } from '../openapi/registry.js';

export const HighlightRequestSchema = z
  .object({
    language: z.string().min(1).max(64).openapi({
      description:
        'highlight.js language name, as `languageForPath` in `shared/codeLanguage.ts` returns it. Unknown names and `plaintext` come back uncolored.',
    }),
    blocks: z
      .array(z.string())
      .min(1)
      .max(HIGHLIGHT_LIMITS.maxBlocks)
      .openapi({ description: 'Code blocks, each highlighted on its own.' }),
  })
  .openapi('HighlightRequest');

const WireLineSchema = z
  .array(z.tuple([z.string(), z.string()]))
  .openapi({ description: '`[text, className]` runs; `className` is empty for plain text.' });

export const HighlightResponseSchema = z
  .object({
    language: z.string().openapi({ description: 'The language used, `plaintext` when unknown.' }),
    blocks: z
      .array(z.array(WireLineSchema))
      .openapi({ description: 'Per block, one entry per line of that block.' }),
  })
  .openapi('HighlightResponse');

registerPath({
  method: 'post',
  path: '/api/highlight',
  tags: ['Code'],
  summary: 'Syntax-highlight code blocks',
  description: `Colors each block with highlight.js and returns it split into lines of runs. At most ${HIGHLIGHT_LIMITS.maxBlocks} blocks and ${HIGHLIGHT_LIMITS.maxTotalChars} characters in total; a block with a line over ${HIGHLIGHT_LIMITS.maxLineChars} characters comes back uncolored.`,
  request: { body: { content: { 'application/json': { schema: HighlightRequestSchema } } } },
  responses: {
    200: {
      description: 'Highlighted blocks.',
      content: { 'application/json': { schema: HighlightResponseSchema } },
    },
    400: {
      description: 'Malformed request.',
      content: { 'application/json': { schema: z.object({ error: z.string() }) } },
    },
    413: {
      description: 'More code than one request may carry.',
      content: { 'application/json': { schema: z.object({ error: z.string() }) } },
    },
  },
});

/** One block's lines, colored when the language is known and no line is minified. */
export function highlightBlock(code: string, language: string): SyntaxToken[][] {
  const plain = () => code.split('\n').map((text) => (text ? [{ text, classes: [] }] : []));
  if (language === PLAIN_LANGUAGE || !hljs.getLanguage(language)) return plain();
  if (code.split('\n').some((l) => l.length > HIGHLIGHT_LIMITS.maxLineChars)) return plain();
  try {
    return tokensByLine(
      tokensFromHljsHtml(hljs.highlight(code, { language, ignoreIllegals: true }).value),
    );
  } catch {
    return plain();
  }
}

export default function createHighlightRoutes(): Router {
  const router = Router();
  router.post('/api/highlight', (req: Request, res: Response) => {
    const parsed = HighlightRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: 'invalid_request' });
    const { language, blocks } = parsed.data;
    const total = blocks.reduce((n, b) => n + b.length, 0);
    if (total > HIGHLIGHT_LIMITS.maxTotalChars) return res.status(413).json({ error: 'too_large' });
    const used = hljs.getLanguage(language) ? language : PLAIN_LANGUAGE;
    return res.json({
      language: used,
      blocks: blocks.map((code) => toWireLines(highlightBlock(code, used))),
    });
  });
  return router;
}

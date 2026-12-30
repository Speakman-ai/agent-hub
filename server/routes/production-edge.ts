/**
 * What the production edge asks the Hub (`modules/production-edge/edge-sync.sh`).
 * Mounted before the sign-in, because the edge has a token of its own that opens
 * these two routes and nothing else.
 *
 *   GET  /api/production-edge/config   held open until there is a new configuration
 *   POST /api/production-edge/refused  the last one could not be loaded
 *
 * On a Hub without an edge both answer 404.
 */
import { createHash, timingSafeEqual } from 'crypto';
import { Router, json as jsonBody, type NextFunction, type Request, type Response } from 'express';
import { z, registerPath } from '../openapi/registry.js';
import { EDGE_HOLD_MS, nextEdgeConfig, recordRefusedConfig } from '../preview/production-edge.js';
import { edgeSetup } from '../preview/production-edge-settings.js';

const RefusedSchema = z.object({ version: z.string().max(64), error: z.string().max(4000) });
const err = (description: string) => ({
  description,
  content: { 'application/json': { schema: z.object({ error: z.string() }) } },
});

registerPath({
  method: 'get',
  path: '/api/production-edge/config',
  tags: ['Environments'],
  summary: 'The configuration of the production edge',
  description:
    'For the edge only, with its own bearer token. `If-None-Match` names the version it has loaded; the request is held until there is another.',
  request: { headers: z.object({ 'If-None-Match': z.string().optional() }) },
  responses: {
    200: {
      description: 'Caddy JSON. `ETag` is its version.',
      content: { 'application/json': { schema: z.object({}).passthrough() } },
    },
    304: { description: 'Nothing new.' },
    401: err('Not the token of the edge.'),
    404: err('This Hub has no production edge.'),
  },
});
registerPath({
  method: 'post',
  path: '/api/production-edge/refused',
  tags: ['Environments'],
  summary: 'The production edge could not load a configuration',
  request: { body: { content: { 'application/json': { schema: RefusedSchema } } } },
  responses: {
    204: { description: 'Noted.' },
    400: err('Not a valid report.'),
    401: err('Not the token of the edge.'),
    404: err('This Hub has no production edge.'),
  },
});

const digest = (value: string): Buffer => createHash('sha256').update(value).digest();

function edgeOnly(req: Request, res: Response, next: NextFunction): void {
  const setup = edgeSetup();
  if (setup.state !== 'ready') {
    res.status(404).json({ error: 'This Hub has no production edge.' });
    return;
  }
  const token = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '';
  if (!timingSafeEqual(digest(token), digest(setup.settings.token))) {
    res.status(401).json({ error: 'Not the token of the edge.' });
    return;
  }
  next();
}

export default function createProductionEdgeRoutes(opts: { holdMs?: number } = {}): Router {
  const router = Router();

  router.get('/api/production-edge/config', edgeOnly, async (req: Request, res: Response) => {
    const gone = new AbortController();
    res.on('close', () => gone.abort());
    try {
      const loaded = /^"([0-9a-f]+)"$/.exec(req.headers['if-none-match'] ?? '')?.[1] ?? null;
      const next = await nextEdgeConfig(loaded, {
        signal: gone.signal,
        holdMs: opts.holdMs ?? EDGE_HOLD_MS,
      });
      if (gone.signal.aborted) return;
      if (!next) {
        res.status(304).end();
        return;
      }
      res.setHeader('ETag', `"${next.version}"`);
      res.type('application/json').send(next.body);
    } catch (e) {
      console.error('[production-edge] building the configuration failed:', e);
      if (!res.headersSent) res.status(500).json({ error: 'The configuration cannot be built.' });
    }
  });

  router.post(
    '/api/production-edge/refused',
    edgeOnly,
    jsonBody({ limit: '32kb' }),
    (req: Request, res: Response) => {
      const parsed = RefusedSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'version and error are required' });
        return;
      }
      console.error(`[production-edge] refused ${parsed.data.version}: ${parsed.data.error}`);
      recordRefusedConfig(parsed.data.version, parsed.data.error);
      res.status(204).end();
    },
  );

  return router;
}

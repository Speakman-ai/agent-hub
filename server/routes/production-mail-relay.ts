/**
 * What the mail relay asks and tells the Hub (`server/mail-relay/relay-hub.ts`).
 * Mounted before the sign-in, because the relay has a token of its own that opens
 * these two routes and nothing else.
 *
 *   GET  /api/production-mail/config  held open until there is a new configuration
 *   POST /api/production-mail/report  what became of mails, announcements and domains
 *
 * On a Hub without a relay both answer 404.
 */
import { createHash, timingSafeEqual } from 'crypto';
import { Router, json as jsonBody, type NextFunction, type Request, type Response } from 'express';
import { RelayReportSchema } from '../mail-relay/mail-wire.js';
import { z, registerPath } from '../openapi/registry.js';
import {
  nextRelayConfig,
  recordRelayReport,
  type RelayReportDeps,
} from '../preview/production-email.js';
import { mailSetup } from '../preview/production-email-settings.js';

const err = (description: string) => ({
  description,
  content: { 'application/json': { schema: z.object({ error: z.string() }) } },
});
const noRelay = err('This Hub has no mail relay.');
const notRelay = err('Not the token of the mail relay.');

registerPath({
  method: 'get',
  path: '/api/production-mail/config',
  tags: ['Environments'],
  summary: 'The configuration of the mail relay of production apps',
  description:
    'For the relay only, with its own bearer token. `If-None-Match` names the version it has; the request is held until there is another.',
  request: { headers: z.object({ 'If-None-Match': z.string().optional() }) },
  responses: {
    200: {
      description: 'What each app may send. `ETag` is its version.',
      content: { 'application/json': { schema: z.object({}).passthrough() } },
    },
    304: { description: 'Nothing new.' },
    401: notRelay,
    404: noRelay,
  },
});
registerPath({
  method: 'post',
  path: '/api/production-mail/report',
  tags: ['Environments'],
  summary: 'What the mail relay did',
  request: { body: { content: { 'application/json': { schema: RelayReportSchema } } } },
  responses: {
    204: { description: 'Recorded.' },
    400: err('Not a valid report.'),
    401: notRelay,
    404: noRelay,
    413: err('More than 4 MB.'),
  },
});

const digest = (value: string): Buffer => createHash('sha256').update(value).digest();

function relayOnly(req: Request, res: Response, next: NextFunction): void {
  const setup = mailSetup();
  if (setup.state !== 'ready') {
    res.status(404).json({ error: 'This Hub has no mail relay.' });
    return;
  }
  const token = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '';
  if (!timingSafeEqual(digest(token), digest(setup.settings.token))) {
    res.status(401).json({ error: 'Not the token of the mail relay.' });
    return;
  }
  next();
}

export default function createProductionMailRelayRoutes(
  deps: RelayReportDeps & { holdMs?: number },
): Router {
  const router = Router();

  router.get('/api/production-mail/config', relayOnly, async (req: Request, res: Response) => {
    const gone = new AbortController();
    res.on('close', () => gone.abort());
    try {
      const loaded = /^"([0-9a-f]+)"$/.exec(req.headers['if-none-match'] ?? '')?.[1] ?? null;
      const next = await nextRelayConfig(loaded, {
        ...{ projectIn: deps.projectIn, signal: gone.signal },
        ...(deps.holdMs !== undefined && { holdMs: deps.holdMs }),
      });
      if (gone.signal.aborted) return;
      if (!next) {
        res.status(304).end();
        return;
      }
      res.setHeader('ETag', `"${next.version}"`);
      res.type('application/json').send(next.body);
    } catch (e) {
      console.error('[production-email] building the configuration failed:', e);
      if (!res.headersSent) res.status(500).json({ error: 'The configuration cannot be built.' });
    }
  });

  router.post(
    '/api/production-mail/report',
    relayOnly,
    jsonBody({ limit: '4mb' }),
    (req: Request, res: Response) => {
      const parsed = RelayReportSchema.safeParse(req.body);
      if (!parsed.success) {
        // Names the field and not its value, which can be an address.
        const where = parsed.error.issues[0]?.path.join('.') ?? '';
        console.error(`[production-email] a report was not valid at ${where}`);
        res.status(400).json({ error: `Not a valid report: ${where}` });
        return;
      }
      try {
        recordRelayReport(parsed.data, deps);
        res.status(204).end();
      } catch (e) {
        console.error('[production-email] recording a report failed:', e);
        res.status(500).json({ error: 'The report could not be recorded.' });
      }
    },
  );

  return router;
}

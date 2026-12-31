/**
 * The mail sink of pull request and QA environments (`preview/mail-sink.ts`): the
 * requests of the mail relay, for apps that are tested. Mounted before the sign-in.
 * Each environment has a token of its own, which opens nothing else.
 */
import {
  Router,
  json as jsonBody,
  type ErrorRequestHandler,
  type NextFunction,
  type Request,
  type Response,
} from 'express';
import {
  AnnouncementSchema,
  MessageSchema,
  SubscriberSchema,
  refusal,
  type MailAnswer,
} from '../mail-relay/mail-rules.js';
import { z, registerPath } from '../openapi/registry.js';
import { MAIL_SINK_PATH, mailSink } from '../preview/mail-sink.js';
import { sinkEnvironmentOf, type SinkEnvironment } from '../preview/production-email-store.js';

const json = <T extends z.ZodTypeAny>(schema: T) => ({ 'application/json': { schema } });
const err = (description: string) => ({
  description,
  content: json(z.object({ error: z.string(), code: z.string() })),
});
const accepted = {
  description: 'Kept. Nothing is sent.',
  content: json(
    z.object({ id: z.string(), state: z.string(), recipients: z.number().int().optional() }),
  ),
};
const bad = {
  400: err('Not a valid request.'),
  401: err('Not the token of a test environment.'),
};
const tooLarge = { 413: err('More than 512 KB (`too_large`).') };
const tags = ['Environments'];
const about = 'For pull request and QA environments, with the token they are given.';

registerPath({
  method: 'post',
  path: `${MAIL_SINK_PATH}/v1/messages`,
  tags,
  summary: 'Keep a transactional mail of a test environment',
  description: about,
  request: { body: { content: json(MessageSchema) } },
  responses: { 202: accepted, ...bad, ...tooLarge },
});
registerPath({
  method: 'post',
  path: `${MAIL_SINK_PATH}/v1/subscribers`,
  tags,
  summary: 'Add someone to the announcement list of a test environment',
  description: about,
  request: { body: { content: json(SubscriberSchema) } },
  responses: {
    201: { description: 'Added.', content: json(z.object({ state: z.string() })) },
    ...bad,
    ...tooLarge,
  },
});
registerPath({
  method: 'delete',
  path: `${MAIL_SINK_PATH}/v1/subscribers/{email}`,
  tags,
  summary: 'Take someone off the announcement list of a test environment',
  description: about,
  request: { params: z.object({ email: z.string() }) },
  responses: { 204: { description: 'Not on the list any more.' }, ...bad },
});
registerPath({
  method: 'post',
  path: `${MAIL_SINK_PATH}/v1/announcements`,
  tags,
  summary: 'Keep an announcement of a test environment',
  description: about,
  request: { body: { content: json(AnnouncementSchema) } },
  responses: {
    202: accepted,
    ...bad,
    ...tooLarge,
    409: err('Nobody is on the list (`no_subscribers`).'),
  },
});

function send(res: Response, { status, body }: MailAnswer): void {
  if (body) res.status(status).json(body);
  else res.status(status).end();
}

/** Before the body is read. */
function environmentOnly(req: Request, res: Response, next: NextFunction): void {
  const env = sinkEnvironmentOf(/^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '');
  if (!env) return send(res, refusal(401, 'unauthorized', 'Not the token of a test environment.'));
  res.locals.environment = env;
  next();
}

/** In the relay's own words, so an app sees in a test what it would see live. */
const unreadable: ErrorRequestHandler = (e, _req, res, next) => {
  const status = (e as { status?: number } | null)?.status;
  if (res.headersSent || !status || status >= 500) return next(e);
  send(
    res,
    status === 413
      ? refusal(413, 'too_large', 'The request is too large.')
      : refusal(400, 'invalid_request', 'The body must be JSON.'),
  );
};

export default function createMailSinkRoutes(): Router {
  const router = Router();
  const body = jsonBody({ limit: '512kb', type: () => true });
  const answer =
    (use: (env: SinkEnvironment, req: Request) => MailAnswer) => (req: Request, res: Response) =>
      send(res, use(res.locals.environment as SinkEnvironment, req));

  router.post(
    '/api/mail-sink/v1/messages',
    environmentOnly,
    body,
    answer((env, req) => mailSink.message(env, req.body)),
  );
  router.post(
    '/api/mail-sink/v1/subscribers',
    environmentOnly,
    body,
    answer((env, req) => mailSink.subscriber(env, req.body)),
  );
  router.delete(
    '/api/mail-sink/v1/subscribers/:email',
    environmentOnly,
    answer((env, req) => mailSink.removeSubscriber(env, String(req.params.email))),
  );
  router.post(
    '/api/mail-sink/v1/announcements',
    environmentOnly,
    body,
    answer((env, req) => mailSink.announcement(env, req.body)),
  );
  router.use('/api/mail-sink', unreadable);
  return router;
}

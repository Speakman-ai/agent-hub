/**
 * The mail sink of pull request and QA environments (`preview/mail-sink.ts`): the
 * requests of the mail relay, for apps that are tested. Mounted before the sign-in.
 * Each environment has a token of its own, which opens nothing else.
 */
import { Router, json as jsonBody, type Request, type Response } from 'express';
import {
  AnnouncementSchema,
  MessageSchema,
  SubscriberSchema,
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
const tags = ['Environments'];
const about = 'For pull request and QA environments, with the token they are given.';

registerPath({
  method: 'post',
  path: `${MAIL_SINK_PATH}/v1/messages`,
  tags,
  summary: 'Keep a transactional mail of a test environment',
  description: about,
  request: { body: { content: json(MessageSchema) } },
  responses: { 202: accepted, ...bad },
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
  responses: { 202: accepted, ...bad, 409: err('Nobody is on the list (`no_subscribers`).') },
});

export default function createMailSinkRoutes(): Router {
  const router = Router();
  const body = jsonBody({ limit: '512kb', type: () => true });

  const answer =
    (use: (env: SinkEnvironment, req: Request) => MailAnswer) => (req: Request, res: Response) => {
      const token = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '';
      const env = sinkEnvironmentOf(token);
      if (!env) {
        res
          .status(401)
          .json({ error: 'Not the token of a test environment.', code: 'unauthorized' });
        return;
      }
      const { status, body: sent } = use(env, req);
      if (sent) res.status(status).json(sent);
      else res.status(status).end();
    };

  router.post(
    '/api/mail-sink/v1/messages',
    body,
    answer((env, req) => mailSink.message(env, req.body)),
  );
  router.post(
    '/api/mail-sink/v1/subscribers',
    body,
    answer((env, req) => mailSink.subscriber(env, req.body)),
  );
  router.delete(
    '/api/mail-sink/v1/subscribers/:email',
    answer((env, req) => mailSink.removeSubscriber(env, String(req.params.email))),
  );
  router.post(
    '/api/mail-sink/v1/announcements',
    body,
    answer((env, req) => mailSink.announcement(env, req.body)),
  );
  return router;
}

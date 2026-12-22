/**
 * `/api/me/slack/*`: the caller's own Slack accounts. Reads and sends run with
 * the user token of the workspace connection. An agent acts as its session's
 * owner for reads; its messages are held as drafts, and it cannot approve
 * them or change connections.
 */
import { Router, type Request, type Response } from 'express';
import { isAgentCredentialRequest } from '../auth.js';
import type { RouteDeps } from '../types.js';
import { SLACK_USER_SCOPES, type SlackDraftWire } from '../../shared/utils/slackInbox.js';
import { resolveGoogleConnectionUserId } from '../google-connection-user.js';
import { registerComponent, registerPath, z } from '../openapi/registry.js';
import {
  claimSlackDraft,
  createSlackDraft,
  deleteSlackConnection,
  discardSlackDraft,
  finishSlackDraft,
  getSlackConnection,
  getSlackDraft,
  listInboxChannels,
  listOpenSlackDrafts,
  listSlackConnections,
  saveSlackConnection,
  setInboxChannel,
  SLACK_UNCONFIRMED_ERROR,
  type SlackConnection,
} from '../slack-inbox-store.js';
import {
  forgetSlackConnection,
  identifySlackToken,
  listSlackConversations,
  postSlackMessage,
  readSlackMessages,
  searchSlackMentions,
  SlackApiError,
  slackConversationName,
} from '../slack-user-client.js';
import { agentSessionIdFromRequest } from './google-chat.js';

const Id = z.string().min(1).max(100);
const ChannelId = z.string().regex(/^[CDG][A-Z0-9]{2,30}$/, 'Invalid Slack conversation id');
const Ts = z.string().regex(/^\d{1,12}\.\d{1,8}$/, 'Invalid Slack message timestamp');
const Text = z.string().trim().min(1).max(12_000);

const ConnectionParams = z.object({ connectionId: Id });
const ChannelParams = z.object({ connectionId: Id, channelId: ChannelId });
const DraftParams = z.object({ draftId: Id });
const ConnectBody = z.object({ token: z.string().trim().min(1).max(500) }).strict();
const ChannelBody = z.object({ inInbox: z.boolean() }).strict();
const MessagesQuery = z.object({
  threadTs: Ts.optional(),
  before: Ts.optional().openapi({
    description: 'Read the page just before this message. A thread is always read whole.',
  }),
});
const SendBody = z.object({ text: Text, threadTs: Ts.optional() }).strict();
const DraftsQuery = z.object({ sessionId: Id.optional() });
const ApproveBody = z
  .object({ revision: z.number().int().positive(), text: Text.optional() })
  .strict();
const DiscardBody = z.object({ revision: z.number().int().positive() }).strict();

const ErrorSchema = registerComponent(
  'SlackInboxError',
  z.object({ error: z.string(), code: z.string() }),
);
const ConnectionSchema = registerComponent(
  'SlackInboxConnection',
  z.object({
    id: z.string(),
    teamId: z.string(),
    teamName: z.string(),
    teamUrl: z.string(),
    slackUserId: z.string(),
    slackUserName: z.string(),
  }),
);
const ConversationSchema = registerComponent(
  'SlackInboxConversation',
  z.object({
    id: z.string(),
    kind: z.enum(['dm', 'group_dm', 'channel']),
    name: z.string(),
    isPrivate: z.boolean(),
    inInbox: z.boolean(),
    lastMessage: z.object({ ts: z.string(), text: z.string() }).nullable(),
  }),
);
const MessageSchema = registerComponent(
  'SlackInboxMessage',
  z.object({
    ts: z.string(),
    threadTs: z.string().nullable(),
    channelId: z.string(),
    channelName: z.string().nullable(),
    userName: z.string(),
    isSelf: z.boolean(),
    text: z.string(),
    replyCount: z.number(),
    fileCount: z.number(),
    permalink: z.string(),
  }),
);
const DraftSchema = registerComponent(
  'SlackInboxDraft',
  z.object({
    id: z.string(),
    connectionId: z.string(),
    sessionId: z.string(),
    channelId: z.string(),
    channelName: z.string().nullable(),
    teamName: z.string(),
    threadTs: z.string().nullable(),
    text: z.string(),
    revision: z.number(),
    status: z.enum(['pending', 'sending', 'unconfirmed', 'sent', 'discarded']),
    error: z.string().nullable(),
    createdAt: z.string(),
  }),
);

const json = (description: string, schema: z.ZodTypeAny) => ({
  description,
  content: { 'application/json': { schema } },
});
const errors = {
  400: json('Invalid request.', ErrorSchema),
  401: json('Authentication required.', ErrorSchema),
  403: json('Only the account owner can do this.', ErrorSchema),
  404: json('Not found.', ErrorSchema),
  409: json('Reconnect needed, or the draft changed.', ErrorSchema),
  429: json('Slack rate limit reached.', ErrorSchema),
  502: json('Slack refused the call or did not answer.', ErrorSchema),
};
const body = (schema: z.ZodTypeAny) => ({
  body: { content: { 'application/json': { schema } } },
});
const Ok = z.object({ ok: z.literal(true) });
const Draft = z.object({ draft: DraftSchema });
const ROOT = '/api/me/slack';
const CONNECTION = `${ROOT}/connections/{connectionId}`;

registerPath({
  method: 'get',
  path: `${ROOT}/connections`,
  tags: ['Slack inbox'],
  summary: "List the caller's linked Slack workspaces",
  responses: {
    200: json('Linked workspaces.', z.object({ connections: z.array(ConnectionSchema) })),
    401: errors[401],
  },
});
registerPath({
  method: 'post',
  path: `${ROOT}/connections`,
  tags: ['Slack inbox'],
  summary: 'Link a Slack workspace with a user token',
  description:
    'Takes the User OAuth Token (`xoxp-`) of an internal app in that workspace. The token is stored encrypted and never returned.',
  request: body(ConnectBody),
  responses: { 201: json('Linked.', z.object({ connection: ConnectionSchema })), ...errors },
});
registerPath({
  method: 'delete',
  path: CONNECTION,
  tags: ['Slack inbox'],
  summary: 'Unlink a Slack workspace and drop its waiting drafts',
  request: { params: ConnectionParams },
  responses: { 200: json('Unlinked.', Ok), 401: errors[401], 403: errors[403], 404: errors[404] },
});
registerPath({
  method: 'get',
  path: `${CONNECTION}/conversations`,
  tags: ['Slack inbox'],
  summary: 'List DMs and joined channels',
  request: { params: ConnectionParams },
  responses: {
    200: json(
      'Conversations, most recent first where known.',
      z.object({
        conversations: z.array(ConversationSchema),
        truncated: z
          .boolean()
          .openapi({ description: 'More conversations exist than are listed.' }),
      }),
    ),
    ...errors,
  },
});
registerPath({
  method: 'put',
  path: `${CONNECTION}/channels/{channelId}`,
  tags: ['Slack inbox'],
  summary: 'Add a channel to the inbox or remove it',
  request: { params: ChannelParams, ...body(ChannelBody) },
  responses: { 200: json('Saved.', Ok), ...errors },
});
registerPath({
  method: 'get',
  path: `${CONNECTION}/mentions`,
  tags: ['Slack inbox'],
  summary: 'Latest messages that mention the caller',
  request: { params: ConnectionParams },
  responses: {
    200: json('Newest first.', z.object({ messages: z.array(MessageSchema) })),
    ...errors,
  },
});
registerPath({
  method: 'get',
  path: `${CONNECTION}/conversations/{channelId}/messages`,
  tags: ['Slack inbox'],
  summary: 'Read a conversation or one thread',
  request: { params: ChannelParams, query: MessagesQuery },
  responses: {
    200: json(
      'A page of messages, oldest first.',
      z.object({ messages: z.array(MessageSchema), hasOlder: z.boolean() }),
    ),
    ...errors,
  },
});
registerPath({
  method: 'post',
  path: `${CONNECTION}/conversations/{channelId}/messages`,
  tags: ['Slack inbox'],
  summary: 'Send a message as the caller',
  description: "A message from an agent session is held as a draft for the owner's approval (202).",
  request: { params: ChannelParams, ...body(SendBody) },
  responses: {
    201: json('Sent.', z.object({ ts: z.string() })),
    202: json(
      'Held for approval.',
      z.object({ status: z.literal('pending_approval'), message: z.string(), draft: DraftSchema }),
    ),
    ...errors,
  },
});
registerPath({
  method: 'get',
  path: `${ROOT}/drafts`,
  tags: ['Slack inbox'],
  summary: 'List agent replies waiting for the caller',
  request: { query: DraftsQuery },
  responses: {
    200: json('Open drafts, oldest first.', z.object({ drafts: z.array(DraftSchema) })),
    400: errors[400],
    401: errors[401],
  },
});
registerPath({
  method: 'post',
  path: `${ROOT}/drafts/{draftId}/approve`,
  tags: ['Slack inbox'],
  summary: 'Send an agent reply, optionally with edited text',
  request: { params: DraftParams, ...body(ApproveBody) },
  responses: { 200: json('Sent.', Draft), ...errors },
});
registerPath({
  method: 'post',
  path: `${ROOT}/drafts/{draftId}/discard`,
  tags: ['Slack inbox'],
  summary: 'Discard an agent reply',
  request: { params: DraftParams, ...body(DiscardBody) },
  responses: { 200: json('Discarded.', Draft), ...errors },
});

function bad(res: Response, status: number, error: string, code: string): void {
  res.status(status).json({ error, code });
}

const TOKEN_ERRORS = new Set([
  'not_authed',
  'invalid_auth',
  'token_expired',
  'token_revoked',
  'account_inactive',
]);

function describeSlackError(err: SlackApiError): { status: number; error: string; code: string } {
  const code = err.slackError;
  if (TOKEN_ERRORS.has(code)) {
    // Not 401: the clients read that as their own Hub sign-in expiring.
    return {
      status: 409,
      error: 'Slack no longer accepts this token. Reconnect the workspace.',
      code: 'slack_reconnect_required',
    };
  }
  if (code === 'missing_scope') {
    return {
      status: 409,
      error: 'The Slack app is missing a permission. Recreate it and reconnect the workspace.',
      code: 'slack_reconnect_required',
    };
  }
  if (code === 'ratelimited' || code === 'rate_limited') {
    return {
      status: 429,
      error: `Slack is limiting requests. Try again in ${err.retryAfterSeconds ?? 30} seconds.`,
      code: 'slack_rate_limited',
    };
  }
  if (code === 'channel_not_found' || code === 'thread_not_found') {
    return { status: 404, error: 'Slack could not find that conversation.', code: 'not_found' };
  }
  if (code === 'unreachable') {
    return { status: 502, error: 'Slack did not answer.', code: 'slack_unreachable' };
  }
  return { status: 502, error: `Slack refused the request (${code}).`, code: 'slack_error' };
}

function sendSlackError(res: Response, err: unknown): void {
  if (!(err instanceof SlackApiError)) {
    console.error('[slack-inbox] request failed:', err);
    return bad(res, 500, 'Something went wrong reading Slack.', 'internal_error');
  }
  const { status, error, code } = describeSlackError(err);
  if (status === 429) res.setHeader('Retry-After', String(err.retryAfterSeconds ?? 30));
  bad(res, status, error, code);
}

/**
 * An agent, not the person. Recovery and autopilot keys name no session, so a
 * session id alone would miss them.
 */
function isAgentCaller(req: Request): boolean {
  return isAgentCredentialRequest(req) || agentSessionIdFromRequest(req) !== null;
}

export default function createSlackInboxRoutes(
  deps: Pick<RouteDeps, 'stmts' | 'broadcast'>,
): Router {
  const router = Router();

  const parse = <T extends z.ZodTypeAny>(
    res: Response,
    schema: T,
    value: unknown,
  ): z.infer<T> | null => {
    const parsed = schema.safeParse(value);
    if (parsed.success) return parsed.data;
    bad(res, 400, parsed.error.issues[0]?.message || 'Invalid request', 'invalid_request');
    return null;
  };

  const requireUser = (req: Request, res: Response): string | null => {
    // The resolver maps any caller to a Hub user; it reads nothing of Google's.
    const uid = resolveGoogleConnectionUserId(req, deps.stmts);
    if (!uid) bad(res, 401, 'Authentication required', 'authentication_required');
    return uid;
  };

  const requireOwner = (req: Request, res: Response): string | null => {
    if (isAgentCaller(req)) {
      bad(
        res,
        403,
        'Only the account owner can do this. Ask them to do it in Agent Hub.',
        'slack_owner_required',
      );
      return null;
    }
    return requireUser(req, res);
  };

  const requireConnection = (
    res: Response,
    uid: string,
    connectionId: string,
  ): SlackConnection | null => {
    const conn = getSlackConnection(connectionId, uid);
    if (!conn) bad(res, 404, 'This Slack workspace is not linked.', 'slack_not_connected');
    return conn;
  };

  const broadcastDraft = (uid: string, draft: SlackDraftWire | null) => {
    if (draft) deps.broadcast?.({ type: 'slack_draft_update', ownerUserId: uid, draft });
  };

  router.get(`${ROOT}/connections`, (req, res) => {
    const uid = requireUser(req, res);
    if (uid) res.json({ connections: listSlackConnections(uid) });
  });

  router.post(`${ROOT}/connections`, async (req, res) => {
    const input = parse(res, ConnectBody, req.body);
    if (!input) return;
    const uid = requireOwner(req, res);
    if (!uid) return;
    if (!input.token.startsWith('xoxp-')) {
      return bad(
        res,
        400,
        'Paste the User OAuth Token, which starts with xoxp-. Bot and app tokens cannot read your messages.',
        'slack_user_token_required',
      );
    }
    try {
      const { scopes, ...identity } = await identifySlackToken(input.token);
      const missing = scopes ? SLACK_USER_SCOPES.filter((s) => !scopes.includes(s)) : [];
      if (missing.length) {
        return bad(
          res,
          400,
          `The Slack app is missing these user scopes: ${missing.join(', ')}. Add them, reinstall the app, and paste the new token.`,
          'slack_scopes_missing',
        );
      }
      const connection = saveSlackConnection(uid, { ...identity, token: input.token });
      forgetSlackConnection(connection.id);
      res.status(201).json({ connection });
    } catch (err: unknown) {
      if (err instanceof SlackApiError && TOKEN_ERRORS.has(err.slackError)) {
        return bad(res, 400, 'Slack did not accept this token.', 'slack_token_invalid');
      }
      sendSlackError(res, err);
    }
  });

  router.delete(`${ROOT}/connections/:connectionId`, (req, res) => {
    const params = parse(res, ConnectionParams, req.params);
    if (!params) return;
    const uid = requireOwner(req, res);
    if (!uid) return;
    if (!deleteSlackConnection(params.connectionId, uid)) {
      return bad(res, 404, 'This Slack workspace is not linked.', 'slack_not_connected');
    }
    forgetSlackConnection(params.connectionId);
    res.json({ ok: true });
  });

  router.get(`${ROOT}/connections/:connectionId/conversations`, async (req, res) => {
    const params = parse(res, ConnectionParams, req.params);
    const uid = params && requireUser(req, res);
    const conn = uid && requireConnection(res, uid, params.connectionId);
    if (!conn) return;
    try {
      res.json(await listSlackConversations(conn, listInboxChannels(conn.id)));
    } catch (err: unknown) {
      sendSlackError(res, err);
    }
  });

  router.put(`${ROOT}/connections/:connectionId/channels/:channelId`, (req, res) => {
    const params = parse(res, ChannelParams, req.params);
    const input = params && parse(res, ChannelBody, req.body);
    const uid = input && requireOwner(req, res);
    const conn = uid && requireConnection(res, uid, params.connectionId);
    if (!conn) return;
    setInboxChannel(conn.id, params.channelId, input.inInbox);
    res.json({ ok: true });
  });

  router.get(`${ROOT}/connections/:connectionId/mentions`, async (req, res) => {
    const params = parse(res, ConnectionParams, req.params);
    const uid = params && requireUser(req, res);
    const conn = uid && requireConnection(res, uid, params.connectionId);
    if (!conn) return;
    try {
      res.json({ messages: await searchSlackMentions(conn) });
    } catch (err: unknown) {
      sendSlackError(res, err);
    }
  });

  const messagesPath = `${ROOT}/connections/:connectionId/conversations/:channelId/messages`;

  router.get(messagesPath, async (req, res) => {
    const params = parse(res, ChannelParams, req.params);
    const query = params && parse(res, MessagesQuery, req.query);
    const uid = query && requireUser(req, res);
    const conn = uid && requireConnection(res, uid, params.connectionId);
    if (!conn) return;
    try {
      res.json(await readSlackMessages(conn, params.channelId, query));
    } catch (err: unknown) {
      sendSlackError(res, err);
    }
  });

  router.post(messagesPath, async (req, res) => {
    const params = parse(res, ChannelParams, req.params);
    const input = params && parse(res, SendBody, req.body);
    const uid = input && requireUser(req, res);
    const conn = uid && requireConnection(res, uid, params.connectionId);
    if (!conn) return;
    const sessionId = agentSessionIdFromRequest(req);
    if (!sessionId && isAgentCaller(req)) {
      return bad(
        res,
        403,
        'An agent can only send from a session, so the reply can wait for approval there.',
        'slack_session_required',
      );
    }
    try {
      if (sessionId) {
        const channelName = await slackConversationName(conn, params.channelId);
        const draft = createSlackDraft({
          userId: uid,
          connectionId: conn.id,
          sessionId,
          channelId: params.channelId,
          channelName,
          threadTs: input.threadTs ?? null,
          text: input.text,
        });
        broadcastDraft(uid, draft);
        res.status(202).json({
          status: 'pending_approval',
          message: 'Not sent yet. The reply is waiting for the session owner to approve it.',
          draft,
        });
        return;
      }
      res
        .status(201)
        .json(await postSlackMessage(conn, params.channelId, input.text, input.threadTs ?? null));
    } catch (err: unknown) {
      if (!sessionId && err instanceof SlackApiError && err.outcomeUnknown) {
        return bad(res, 502, SLACK_UNCONFIRMED_ERROR, 'slack_send_unconfirmed');
      }
      sendSlackError(res, err);
    }
  });

  router.get(`${ROOT}/drafts`, (req, res) => {
    const query = parse(res, DraftsQuery, req.query);
    const uid = query && requireUser(req, res);
    if (uid) res.json({ drafts: listOpenSlackDrafts(uid, query.sessionId) });
  });

  const draftChanged = (res: Response, uid: string, draftId: string) =>
    getSlackDraft(draftId, uid)
      ? bad(
          res,
          409,
          'This draft changed or was already handled. Review it again.',
          'slack_draft_changed',
        )
      : bad(res, 404, 'Draft not found.', 'not_found');

  router.post(`${ROOT}/drafts/:draftId/approve`, async (req, res) => {
    const params = parse(res, DraftParams, req.params);
    const input = params && parse(res, ApproveBody, req.body);
    const uid = input && requireOwner(req, res);
    if (!uid) return;
    const claimed = claimSlackDraft(params.draftId, uid, input.revision, input.text);
    if (!claimed) return draftChanged(res, uid, params.draftId);
    broadcastDraft(uid, claimed);
    try {
      // The draft row cascades with its connection, so it is still linked here.
      const conn = getSlackConnection(claimed.connectionId, uid) as SlackConnection;
      await postSlackMessage(conn, claimed.channelId, claimed.text, claimed.threadTs);
    } catch (err: unknown) {
      const unknown = !(err instanceof SlackApiError) || err.outcomeUnknown;
      const error = unknown ? SLACK_UNCONFIRMED_ERROR : describeSlackError(err).error;
      broadcastDraft(
        uid,
        finishSlackDraft(claimed, uid, unknown ? 'unconfirmed' : 'pending', error),
      );
      if (unknown) return bad(res, 502, error, 'slack_send_unconfirmed');
      return sendSlackError(res, err);
    }
    const draft = finishSlackDraft(claimed, uid, 'sent');
    broadcastDraft(uid, draft);
    // Unlinking the workspace mid-send removes the row; the message still went out.
    res.json({ draft: draft ?? { ...claimed, status: 'sent' } });
  });

  router.post(`${ROOT}/drafts/:draftId/discard`, (req, res) => {
    const params = parse(res, DraftParams, req.params);
    const input = params && parse(res, DiscardBody, req.body);
    const uid = input && requireOwner(req, res);
    if (!uid) return;
    const draft = discardSlackDraft(params.draftId, uid, input.revision);
    if (!draft) return draftChanged(res, uid, params.draftId);
    broadcastDraft(uid, draft);
    res.json({ draft });
  });

  return router;
}

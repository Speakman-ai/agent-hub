/**
 * Per-user 1Password connection (Settings → Account → Connections).
 *
 *   GET    /api/auth/me/onepassword  — connection status (token masked)
 *   PUT    /api/auth/me/onepassword  — save a Service Account token
 *   DELETE /api/auth/me/onepassword  — disconnect
 *
 * The token is stored encrypted on the user row and exported as
 * OP_SERVICE_ACCOUNT_TOKEN only into sessions the user owns (see
 * `resolveUserCliCredOverride` / `buildSpawnEnv`).
 */
import { Router, Request, Response } from 'express';
import type { AuthenticatedRequest } from '../auth.js';
import { getUserOnePasswordAuth, setUserOnePasswordAuth } from '../users-store.js';
import {
  describeOnePasswordToken,
  isOnePasswordServiceAccountToken,
  maskOnePasswordToken,
} from '../onepassword-token.js';
import { registerPath, z } from '../openapi/registry.js';
import { ErrorResponse } from '../openapi/schemas/auth.js';

const PATH = '/api/auth/me/onepassword';

const OnePasswordStatus = z.object({
  connected: z.boolean(),
  token: z.string().nullable().openapi({ description: 'Masked token (`ops_xxxx…`).' }),
  signInAddress: z.string().nullable(),
  email: z.string().nullable().openapi({ description: 'Service account email.' }),
  updatedAt: z.string().nullable(),
});

const OnePasswordPutBody = z.object({
  token: z.string().min(1).max(8192),
});

const authErrors = {
  401: {
    description: 'No user identity on the request.',
    content: { 'application/json': { schema: ErrorResponse } },
  },
  404: {
    description: 'User not found.',
    content: { 'application/json': { schema: ErrorResponse } },
  },
};

registerPath({
  method: 'get',
  path: PATH,
  tags: ['Auth'],
  summary: "Get the caller's 1Password connection status.",
  responses: {
    200: {
      description: 'Connection status. The token is always masked.',
      content: { 'application/json': { schema: OnePasswordStatus } },
    },
    ...authErrors,
  },
});

registerPath({
  method: 'put',
  path: PATH,
  tags: ['Auth'],
  summary: 'Connect 1Password with a Service Account token.',
  description:
    'Stores the token encrypted. Sessions the caller owns receive it as OP_SERVICE_ACCOUNT_TOKEN so agents can run `op read`.',
  request: { body: { content: { 'application/json': { schema: OnePasswordPutBody } } } },
  responses: {
    200: {
      description: 'Saved.',
      content: { 'application/json': { schema: OnePasswordStatus } },
    },
    400: {
      description: 'Not a 1Password Service Account token.',
      content: { 'application/json': { schema: ErrorResponse } },
    },
    ...authErrors,
  },
});

registerPath({
  method: 'delete',
  path: PATH,
  tags: ['Auth'],
  summary: 'Disconnect 1Password.',
  responses: {
    200: {
      description: 'Disconnected.',
      content: { 'application/json': { schema: OnePasswordStatus } },
    },
    ...authErrors,
  },
});

function toStatus(token: string | null, updatedAt: string | null) {
  const info = token ? describeOnePasswordToken(token) : { signInAddress: null, email: null };
  return {
    connected: !!token,
    token: maskOnePasswordToken(token),
    signInAddress: info.signInAddress,
    email: info.email,
    updatedAt: token ? updatedAt : null,
  };
}

export default function createOnePasswordRoutes(): Router {
  const router = Router();

  const userId = (req: Request, res: Response): string | null => {
    const uid = (req as AuthenticatedRequest).authUserId;
    if (!uid) {
      res.status(401).json({ error: 'Authentication required', code: 'no_user_identity' });
      return null;
    }
    return uid;
  };

  router.get(PATH, (req: Request, res: Response) => {
    const uid = userId(req, res);
    if (!uid) return;
    const stored = getUserOnePasswordAuth(uid);
    if (!stored) {
      res.status(404).json({ error: 'User not found' });
      return;
    }
    res.json(toStatus(stored.apiKey, stored.updatedAt));
  });

  router.put(PATH, (req: Request, res: Response) => {
    const uid = userId(req, res);
    if (!uid) return;
    const parsed = OnePasswordPutBody.safeParse(req.body);
    if (!parsed.success || !isOnePasswordServiceAccountToken(parsed.data.token)) {
      res.status(400).json({
        error: 'That is not a 1Password Service Account token. It should start with "ops_".',
        code: 'invalid_onepassword_token',
      });
      return;
    }
    const saved = setUserOnePasswordAuth(uid, parsed.data.token);
    if (!saved) {
      res.status(404).json({ error: 'User not found' });
      return;
    }
    res.json(toStatus(saved.apiKey, saved.updatedAt));
  });

  router.delete(PATH, (req: Request, res: Response) => {
    const uid = userId(req, res);
    if (!uid) return;
    const saved = setUserOnePasswordAuth(uid, null);
    if (!saved) {
      res.status(404).json({ error: 'User not found' });
      return;
    }
    res.json(toStatus(null, null));
  });

  return router;
}

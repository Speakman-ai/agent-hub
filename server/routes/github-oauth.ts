/**
 * "Sign in with GitHub" user-identity endpoints.
 *
 *   GET    /api/auth/github/start     — returns { authorizeUrl }; client redirects the browser
 *   GET    /api/auth/github/callback  — public; validates state, exchanges code, stores tokens, redirects back to the UI
 *   GET    /api/auth/github/status    — { connected, login, connectedAt, tokenExpiresAt }
 *   DELETE /api/auth/github           — disconnect the calling user's GitHub link
 *
 * CSRF / identity binding on callback:
 *   The callback lands via a cross-origin redirect from github.com, so
 *   the hub's bearer JWT is not sent. We instead mint a short-lived
 *   signed state token (`signJwt` with `purpose: 'github-oauth'`) at
 *   `/start` that carries the authenticated user's `uid`. On callback we
 *   verify the state, pull `uid`, and store tokens against that user.
 *   The state signature is what prevents an attacker from forging a
 *   callback that links their GitHub account to someone else's hub user.
 *
 * Config requirements:
 *   `config.personalOAuth.clientId` and `config.personalOAuth.clientSecret`
 *   must be set. When missing, `/start` returns 503 so the UI can surface
 *   "GitHub sign-in not configured" instead of hanging the user on a broken
 *   redirect. PAT connect via `/api/auth/github/connect-token` works without
 *   server-side OAuth credentials.
 */
import { Router, Request, Response } from 'express';
import type { RouteDeps, AppConfig } from '../types.js';
import { signJwt, verifyJwt } from '../jwt.js';
import { getAuthRecord } from '../auth-store.js';
import { buildAuthorizeUrl, exchangeCodeForToken, fetchUserInfo } from '../github-oauth.js';
import {
  connectionGeneration,
  upsertGithubConnection,
  getGithubConnectionStatus,
  deleteGithubConnection,
} from '../github-connections-store.js';
import { resetRepoAccessCache } from '../repo-aware-token.js';
import { resolveGithubConnectionUserId } from '../github-connection-user.js';
import { resolveOAuthAppCredentials } from '../spawn-github-credentials.js';
import { isLocalBundledServer } from '../auth.js';
import {
  cancelPendingFlow,
  registerPendingFlow,
  reserveDeviceAttempt,
  isFlowCurrent,
  deletePendingFlow,
  getPendingFlow,
  noteSlowDown,
  pollDeviceToken,
  readGhCliToken,
  requestDeviceCode,
} from '../github-device-flow.js';
import type { GitHubTokenResponse } from '../github-oauth.js';
import { sanitizeOAuthReturnTo } from '../oauth-return-to.js';
import { registerPath, z } from '../openapi/registry.js';
import {
  ErrorResponse,
  GithubConnectTokenBody,
  GithubDevicePollBody,
  ZodErrorResponse,
  formatZodError,
} from '../openapi/schemas/auth.js';

// OpenAPI registrations (GitHub OAuth / PAT sign-in)
registerPath({
  method: 'get',
  path: '/api/auth/github/start',
  tags: ['Auth'],
  summary: 'Mint a signed state token + return the GitHub authorize URL.',
  request: { query: z.object({ returnTo: z.string().optional() }) },
  responses: {
    200: {
      description: 'Authorize URL the client should redirect the browser to.',
      content: {
        'application/json': { schema: z.object({ authorizeUrl: z.string() }) },
      },
    },
    401: {
      description: 'Not authenticated.',
      content: { 'application/json': { schema: ErrorResponse } },
    },
    503: {
      description: 'GitHub OAuth not configured on the server.',
      content: { 'application/json': { schema: ErrorResponse } },
    },
  },
});

registerPath({
  method: 'get',
  path: '/api/auth/github/callback',
  tags: ['Auth'],
  summary: 'GitHub OAuth callback — exchanges code for tokens (HTML response).',
  request: {
    query: z.object({
      code: z.string().optional(),
      state: z.string().optional(),
      error: z.string().optional(),
    }),
  },
  responses: {
    200: {
      description: 'Successful sign-in (HTML status page).',
      content: { 'text/html': { schema: z.string() } },
    },
    400: {
      description: 'Missing or invalid parameters.',
      content: { 'text/html': { schema: z.string() } },
    },
    502: {
      description: 'GitHub token exchange failed.',
      content: { 'text/html': { schema: z.string() } },
    },
    409: {
      description: 'GitHub was connected or disconnected another way meanwhile (HTML status page).',
      content: { 'text/html': { schema: z.string() } },
    },
    503: {
      description: 'Server not ready or OAuth not configured.',
      content: { 'text/html': { schema: z.string() } },
    },
  },
});

registerPath({
  method: 'get',
  path: '/api/auth/github/status',
  tags: ['Auth'],
  summary: 'GitHub connection status for the calling user.',
  responses: {
    200: {
      description: 'Connection summary.',
      content: {
        'application/json': {
          schema: z.object({
            connected: z.boolean(),
            login: z.string().nullable().optional(),
            connectedAt: z.string().nullable().optional(),
            tokenExpiresAt: z.string().nullable().optional(),
            serverConfigured: z.boolean(),
            deviceFlowAvailable: z.boolean(),
            ghCliImportAvailable: z.boolean(),
          }),
        },
      },
    },
    401: {
      description: 'Not authenticated.',
      content: { 'application/json': { schema: ErrorResponse } },
    },
  },
});

registerPath({
  method: 'delete',
  path: '/api/auth/github',
  tags: ['Auth'],
  summary: 'Disconnect the calling user from GitHub.',
  responses: {
    200: {
      description: 'Disconnected.',
      content: { 'application/json': { schema: z.object({ ok: z.literal(true) }) } },
    },
    401: {
      description: 'Not authenticated.',
      content: { 'application/json': { schema: ErrorResponse } },
    },
  },
});

registerPath({
  method: 'post',
  path: '/api/auth/github/connect-token',
  tags: ['Auth'],
  summary: 'Connect via a GitHub Personal Access Token (PAT).',
  request: {
    body: { content: { 'application/json': { schema: GithubConnectTokenBody } } },
  },
  responses: {
    200: {
      description: 'Token validated and stored.',
      content: {
        'application/json': {
          schema: z.object({ ok: z.literal(true), login: z.string() }),
        },
      },
    },
    400: {
      description: 'Missing or invalid token.',
      content: { 'application/json': { schema: ZodErrorResponse } },
    },
    401: {
      description: 'Not authenticated.',
      content: { 'application/json': { schema: ErrorResponse } },
    },
    409: {
      description: 'GitHub was connected or disconnected another way meanwhile; nothing saved.',
      content: { 'application/json': { schema: ErrorResponse } },
    },
    502: {
      description: 'GitHub API call failed.',
      content: { 'application/json': { schema: ErrorResponse } },
    },
  },
});

const HubAuthRequired = {
  description: 'Not authenticated.',
  content: { 'application/json': { schema: ErrorResponse } },
};

registerPath({
  method: 'post',
  path: '/api/auth/github/device/start',
  tags: ['Auth'],
  summary: 'Start a GitHub device-flow sign-in for the calling user.',
  responses: {
    200: {
      description: 'Code to show the person and the page to enter it on.',
      content: {
        'application/json': {
          schema: z.object({
            flowId: z.string(),
            userCode: z.string(),
            verificationUri: z.string(),
            expiresIn: z.number(),
            interval: z.number(),
          }),
        },
      },
    },
    401: HubAuthRequired,
    409: {
      description: 'A newer sign-in or a connect/disconnect replaced this attempt.',
      content: { 'application/json': { schema: ErrorResponse } },
    },
    502: {
      description: 'GitHub refused the device code request.',
      content: { 'application/json': { schema: ErrorResponse } },
    },
    503: {
      description: 'No device-flow client ID configured.',
      content: { 'application/json': { schema: ErrorResponse } },
    },
  },
});

registerPath({
  method: 'post',
  path: '/api/auth/github/device/poll',
  tags: ['Auth'],
  summary: 'Check whether the person approved a device-flow sign-in.',
  request: {
    body: { content: { 'application/json': { schema: GithubDevicePollBody } } },
  },
  responses: {
    200: {
      description:
        'Flow state. `connected` means the token is stored; `superseded` means the flow was cancelled, replaced by a newer sign-in, or GitHub was connected or disconnected another way since it started, so no token was stored.',
      content: {
        'application/json': {
          schema: z.object({
            status: z.enum(['pending', 'connected', 'expired', 'denied', 'superseded']),
            login: z.string().optional(),
            interval: z.number().optional(),
          }),
        },
      },
    },
    400: {
      description: 'Missing flowId.',
      content: { 'application/json': { schema: ZodErrorResponse } },
    },
    401: HubAuthRequired,
    404: {
      description: 'Unknown or expired flow, or one started by another user.',
      content: { 'application/json': { schema: ErrorResponse } },
    },
    502: {
      description: 'GitHub call failed.',
      content: { 'application/json': { schema: ErrorResponse } },
    },
  },
});

registerPath({
  method: 'post',
  path: '/api/auth/github/device/cancel',
  tags: ['Auth'],
  summary: 'Cancel a device-flow sign-in so it can no longer store a token.',
  request: {
    body: { content: { 'application/json': { schema: GithubDevicePollBody } } },
  },
  responses: {
    200: {
      description: 'Cancelled (idempotent; unknown flows are ignored).',
      content: { 'application/json': { schema: z.object({ ok: z.literal(true) }) } },
    },
    400: {
      description: 'Missing flowId.',
      content: { 'application/json': { schema: ZodErrorResponse } },
    },
    401: HubAuthRequired,
  },
});

registerPath({
  method: 'get',
  path: '/api/auth/github/gh-cli',
  tags: ['Auth'],
  summary: 'Whether this computer has a gh CLI login to reuse (local app only).',
  responses: {
    200: {
      description: 'gh login on this computer, if any.',
      content: {
        'application/json': {
          schema: z.object({ available: z.boolean(), login: z.string().nullable() }),
        },
      },
    },
    401: HubAuthRequired,
    404: {
      description: 'Not the local app.',
      content: { 'application/json': { schema: ErrorResponse } },
    },
  },
});

registerPath({
  method: 'post',
  path: '/api/auth/github/gh-cli',
  tags: ['Auth'],
  summary: "Connect GitHub with this computer's gh CLI login (local app only).",
  responses: {
    200: {
      description: 'Connected.',
      content: {
        'application/json': {
          schema: z.object({ ok: z.literal(true), login: z.string() }),
        },
      },
    },
    401: HubAuthRequired,
    404: {
      description: 'Not the local app.',
      content: { 'application/json': { schema: ErrorResponse } },
    },
    409: {
      description:
        'gh is not installed or not signed in, or GitHub was connected or disconnected another way meanwhile.',
      content: { 'application/json': { schema: ErrorResponse } },
    },
    502: {
      description: 'GitHub rejected the gh token.',
      content: { 'application/json': { schema: ErrorResponse } },
    },
  },
});

const CONNECTION_CHANGED = {
  error: 'Your GitHub connection changed while this request ran. Check Settings and try again.',
  code: 'github_connection_changed',
};

/**
 * Persist a token from an OAuth exchange, gh import or device flow, only if
 * the user's connection generation still equals `ifGeneration`. Every caller
 * awaits GitHub first, so it reads the generation before its first await;
 * a connect or disconnect the person made meanwhile then wins. Returns
 * false when the write was refused.
 */
function storeOAuthTokens(
  userId: string,
  login: string,
  tokens: GitHubTokenResponse,
  ifGeneration: number,
  deviceClientId: string | null = null,
): boolean {
  const nowMs = Date.now();
  // `expires_in` / `refresh_token` are optional in the OAuth response; see
  // `GitHubTokenResponse`. Nulls mean the connection has no refresh path.
  const tokenExpiresAt =
    typeof tokens.expires_in === 'number' && tokens.expires_in > 0
      ? new Date(nowMs + tokens.expires_in * 1000).toISOString()
      : null;
  const refreshToken = tokens.refresh_token || null;
  const refreshExpiresAt =
    refreshToken && typeof tokens.refresh_token_expires_in === 'number'
      ? new Date(nowMs + tokens.refresh_token_expires_in * 1000).toISOString()
      : null;
  const stored = upsertGithubConnection({
    userId,
    login,
    accessToken: tokens.access_token,
    tokenExpiresAt,
    refreshToken,
    refreshExpiresAt,
    ifGeneration,
    deviceClientId,
  });
  // Drop the per-repo "which Owner can read this?" cache so system-spawned
  // sessions re-probe against the fresh token instead of waiting out the TTL.
  if (stored) resetRepoAccessCache();
  return stored;
}

function hubAuthRequired(res: Response): void {
  res.status(401).json({
    error: 'Hub authentication required before connecting GitHub.',
    code: 'hub_auth_required',
  });
}

const STATE_TOKEN_TTL_SEC = 10 * 60; // 10 min — plenty for the redirect round-trip
const STATE_PURPOSE = 'github-oauth';

interface GithubOAuthState {
  /** JWT `sub` — the authenticated hub user id when the state was minted. */
  sub: string;
  purpose: string;
  returnTo?: string;
}

/**
 * Local alias for the canonical OAuth-credentials resolver. Lives in
 * `spawn-github-credentials.ts` so the spawn-time `chat.ts` path and
 * these route handlers stay in lockstep on which OAuth App is used to
 * exchange codes / refresh tokens. See that module for precedence.
 */
function getOAuthCredentials(config: AppConfig): { clientId: string; clientSecret: string } | null {
  return resolveOAuthAppCredentials(config);
}

/**
 * Resolve the hub user id that owns the GitHub connection for this
 * request. Three paths:
 *
 *   1. JWT-authenticated request → `authUserId` is the resolved user row id.
 *   2. Local-mode org bypass → `authUserId` is unset because the auth
 *      middleware short-circuits without resolving a user row, but the
 *      install IS effectively single-tenant. Lazily get-or-create a
 *      deterministic synthetic user (`local-<orgId>`) so the GitHub
 *      connection has a stable anchor in the `users` table. Without
 *      this, "Sign in with GitHub" returned a confusing 401 in every
 *      Electron / desktop install.
 *   3. apiKey-only request → return `null`. The apiKey is a shared
 *      break-glass secret across machines and sub-agents; binding a
 *      personal GitHub identity to it would attribute "merge as user"
 *      actions to whoever held the secret, not the human at the
 *      keyboard. Personal GitHub sign-in requires real auth.
 */
function resolveOAuthUserId(req: Request): string | null {
  return resolveGithubConnectionUserId(req);
}

function getRedirectUri(config: AppConfig, req: Request): string {
  // Prefer the configured public URL (prod behind nginx) so that the
  // URI registered on the GitHub App matches. Fall back to the incoming
  // request's origin for local dev where publicUrl is null.
  const base =
    config.publicUrl?.replace(/\/+$/, '') ||
    `${req.protocol}://${req.get('host') || `localhost:${config.port}`}`;
  return `${base}/api/auth/github/callback`;
}

/** Replace HTML-special characters with their entity equivalents. */
function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderCallbackPage(opts: {
  title: string;
  message: string;
  redirectTo?: string;
  isError: boolean;
}): string {
  const safeTitle = escapeHtml(opts.title);
  const safeMessage = escapeHtml(opts.message);
  const safeRedirect = opts.redirectTo ? escapeHtml(opts.redirectTo) : '';
  const redirectMeta = safeRedirect
    ? `<meta http-equiv="refresh" content="2;url=${safeRedirect}">`
    : '';
  const color = opts.isError ? '#ef4444' : '#10b981';
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
${redirectMeta}
<title>${safeTitle}</title>
<style>
  body { font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; background: #0b0f17; color: #e5e7eb; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; }
  .card { max-width: 420px; text-align: center; padding: 32px; background: #111827; border: 1px solid #1f2937; border-radius: 12px; }
  h1 { margin: 0 0 8px; font-size: 18px; color: ${color}; }
  p { margin: 0; color: #9ca3af; font-size: 14px; line-height: 1.6; }
</style>
</head>
<body>
<div class="card">
<h1>${safeTitle}</h1>
<p>${safeMessage}</p>
</div>
</body>
</html>`;
}

export default function createGithubOAuthRoutes(deps: RouteDeps): Router {
  const { config } = deps;
  const router = Router();

  // Start: mint state token + authorize URL
  router.get('/api/auth/github/start', (req: Request, res: Response) => {
    const uid = resolveOAuthUserId(req);
    if (!uid) {
      return res.status(401).json({ error: 'Not authenticated' });
    }
    const creds = getOAuthCredentials(config);
    if (!creds) {
      return res.status(503).json({
        error: 'GitHub OAuth is not configured on this server',
        code: 'github_oauth_not_configured',
      });
    }
    const record = getAuthRecord();
    if (!record) {
      // Pre-setup — nobody can be authenticated anyway, but belt-and-suspenders.
      return res.status(503).json({ error: 'Auth not initialized' });
    }
    // Accept same-origin web paths and the mobile app's deep-link scheme;
    // reject absolute/protocol-relative URLs to prevent open-redirect.
    const returnTo = sanitizeOAuthReturnTo(req.query.returnTo);

    const stateToken = signJwt(uid, record.jwtSecret, {
      expiresInSec: STATE_TOKEN_TTL_SEC,
      claims: { purpose: STATE_PURPOSE, ...(returnTo && { returnTo }) },
    });
    const authorizeUrl = buildAuthorizeUrl({
      clientId: creds.clientId,
      redirectUri: getRedirectUri(config, req),
      state: stateToken,
    });
    return res.json({ authorizeUrl });
  });

  // Callback: exchange code, persist tokens
  // Public path — GitHub redirects the user here with no auth header.
  // Identity is carried by the signed `state` JWT.
  router.get('/api/auth/github/callback', async (req: Request, res: Response) => {
    // Restrictive CSP: this page is a static status card with inline styles —
    // no scripts, images, or external resources should ever load.
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'");
    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    const errorParam = typeof req.query.error === 'string' ? req.query.error : '';

    if (errorParam) {
      return res
        .status(400)
        .type('html')
        .send(
          renderCallbackPage({
            title: 'GitHub sign-in cancelled',
            message: `GitHub reported: ${errorParam}. You can close this tab and try again.`,
            isError: true,
          }),
        );
    }
    if (!code || !state) {
      return res
        .status(400)
        .type('html')
        .send(
          renderCallbackPage({
            title: 'Missing parameters',
            message: 'The callback URL was missing `code` or `state`.',
            isError: true,
          }),
        );
    }

    const record = getAuthRecord();
    if (!record) {
      return res
        .status(503)
        .type('html')
        .send(
          renderCallbackPage({
            title: 'Server not ready',
            message: 'Auth is not configured on this server.',
            isError: true,
          }),
        );
    }

    const verification = verifyJwt(state, record.jwtSecret);
    if (!verification.ok || !verification.payload) {
      return res
        .status(400)
        .type('html')
        .send(
          renderCallbackPage({
            title: 'Invalid state token',
            message: `The state parameter could not be verified (${verification.reason}). This can happen if the sign-in took too long. Please try again.`,
            isError: true,
          }),
        );
    }
    const payload = verification.payload as unknown as GithubOAuthState;
    if (payload.purpose !== STATE_PURPOSE || typeof payload.sub !== 'string' || !payload.sub) {
      return res
        .status(400)
        .type('html')
        .send(
          renderCallbackPage({
            title: 'Invalid state token',
            message: 'The state parameter was not issued for GitHub sign-in.',
            isError: true,
          }),
        );
    }
    const callerUserId = payload.sub;

    const creds = getOAuthCredentials(config);
    if (!creds) {
      return res
        .status(503)
        .type('html')
        .send(
          renderCallbackPage({
            title: 'GitHub OAuth not configured',
            message: 'The server is missing GitHub App OAuth credentials.',
            isError: true,
          }),
        );
    }

    const generation = connectionGeneration(callerUserId);
    try {
      const tokens = await exchangeCodeForToken({
        credentials: creds,
        code,
        redirectUri: getRedirectUri(config, req),
      });
      const userInfo = await fetchUserInfo({ accessToken: tokens.access_token });
      if (!storeOAuthTokens(callerUserId, userInfo.login, tokens, generation)) {
        return res
          .status(409)
          .type('html')
          .send(
            renderCallbackPage({
              title: 'GitHub connection changed',
              message: CONNECTION_CHANGED.error,
              isError: true,
            }),
          );
      }

      // Defense-in-depth: re-validate returnTo at render time even though
      // the /start route already filters it before signing the state JWT.
      // A mobile deep-link scheme (agenthub://…) redirects the in-app
      // browser back into the app, closing the OAuth session.
      const returnTo = sanitizeOAuthReturnTo(payload.returnTo) ?? '/';
      return res
        .status(200)
        .type('html')
        .send(
          renderCallbackPage({
            title: `Connected as @${userInfo.login}`,
            message: `Returning you to Agent Hub…`,
            redirectTo: returnTo,
            isError: false,
          }),
        );
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[github-oauth] Callback failed: ${msg.split('\n')[0]}`);
      return res
        .status(502)
        .type('html')
        .send(
          renderCallbackPage({
            title: 'GitHub sign-in failed',
            message: msg.split('\n')[0],
            isError: true,
          }),
        );
    }
  });

  // Status: for the Settings UI to render "Connected as @foo"
  router.get('/api/auth/github/status', (req: Request, res: Response) => {
    const uid = resolveOAuthUserId(req);
    if (!uid) {
      return res.status(401).json({
        error: 'Hub authentication required before saving a GitHub token.',
        hint: 'Sign in to Agent Hub (Account / login), or access this server as the local bundled app. The PAT itself was not checked yet.',
        code: 'hub_auth_required',
      });
    }
    const status = getGithubConnectionStatus(uid);
    const creds = getOAuthCredentials(config);
    return res.json({
      ...status,
      serverConfigured: !!creds,
      deviceFlowAvailable: !!config.githubDeviceClientId,
      ghCliImportAvailable: isLocalBundledServer(),
    });
  });

  // Disconnect
  router.delete('/api/auth/github', (req: Request, res: Response) => {
    const uid = resolveOAuthUserId(req);
    if (!uid) {
      return res.status(401).json({
        error: 'Hub authentication required before saving a GitHub token.',
        hint: 'Sign in to Agent Hub (Account / login), or access this server as the local bundled app. The PAT itself was not checked yet.',
        code: 'hub_auth_required',
      });
    }
    deleteGithubConnection(uid);
    // Same reasoning as the callback path — drop the per-repo cache
    // so disconnecting an Owner doesn't keep routing system spawns
    // to a now-invalid token for the next 5 minutes.
    resetRepoAccessCache();
    return res.json({ ok: true });
  });

  // PAT (Personal Access Token) sign-in
  // Alternative to OAuth when personalOAuth is not configured.
  // configured (no public URL, local-only Electron, fresh setup wizard
  // before any GitHub App exists). The user generates a fine-grained or
  // classic PAT at github.com/settings/tokens, pastes it, we validate it
  // against /user, and store it per-user in the same `users` columns the
  // OAuth flow uses. PATs don't have a refresh-token contract, so we
  // store a far-future expiry that bypasses the refresh path in
  // getActiveAccessToken; if/when the PAT expires upstream, GitHub
  // returns 401 to the consumer (PR list etc.) and the user reconnects.
  router.post('/api/auth/github/connect-token', async (req: Request, res: Response) => {
    const uid = resolveOAuthUserId(req);
    if (!uid) {
      return res.status(401).json({
        error: 'Hub authentication required before saving a GitHub token.',
        hint: 'Sign in to Agent Hub (Account / login), or access this server as the local bundled app. The PAT itself was not checked yet.',
        code: 'hub_auth_required',
      });
    }

    const parsedConnect = GithubConnectTokenBody.safeParse(req.body ?? {});
    if (!parsedConnect.success) {
      // Preserve the legacy "token is required" wording for missing/empty token.
      const tokenMissing = parsedConnect.error.issues.some(
        (i) => i.path[0] === 'token' && (i.code === 'invalid_type' || i.code === 'too_small'),
      );
      if (tokenMissing) {
        return res.status(400).json({ error: 'token is required' });
      }
      return res.status(400).json(formatZodError(parsedConnect.error));
    }
    const token = parsedConnect.data.token.trim();
    if (!token) {
      return res.status(400).json({ error: 'token is required' });
    }

    const generation = connectionGeneration(uid);
    try {
      const userInfo = await fetchUserInfo({ accessToken: token });
      const nowMs = Date.now();
      // ~100 years out — the schema's NOT-NULL constraint on these cols
      // is satisfied with a sentinel that getActiveAccessToken will see
      // as "way beyond the refresh safety window" and return the token
      // directly without attempting a refresh.
      const farFuture = new Date(nowMs + 100 * 365 * 24 * 60 * 60 * 1000).toISOString();
      const stored = upsertGithubConnection({
        userId: uid,
        login: userInfo.login,
        accessToken: token,
        ifGeneration: generation,
        tokenExpiresAt: farFuture,
        // Mirror the access token into the refresh slot as a sentinel —
        // we never call refreshUserToken for PAT connections (no OAuth
        // creds are required because the token itself is long-lived),
        // but the column is NOT NULL.
        refreshToken: token,
        refreshExpiresAt: farFuture,
      });
      if (!stored) return res.status(409).json(CONNECTION_CHANGED);
      // Drop the per-repo Owner-access cache so a freshly pasted PAT
      // takes effect immediately for system-spawned sessions instead
      // of waiting out the 5-min probe TTL.
      resetRepoAccessCache();
      return res.json({ ok: true, login: userInfo.login });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      const firstLine = msg.split('\n')[0];
      // 401 from GitHub means "bad token" — surface that explicitly so
      // the UI can say "invalid token" instead of a generic 502.
      if (firstLine.includes('(401)') || firstLine.includes('Bad credentials')) {
        return res.status(400).json({ error: 'Invalid GitHub token (GitHub rejected it)' });
      }
      console.warn(`[github-oauth] connect-token failed: ${firstLine}`);
      return res.status(502).json({ error: firstLine });
    }
  });

  router.post('/api/auth/github/device/start', async (req: Request, res: Response) => {
    const uid = resolveOAuthUserId(req);
    if (!uid) return hubAuthRequired(res);
    const clientId = config.githubDeviceClientId;
    if (!clientId) {
      return res.status(503).json({
        error: 'GitHub device sign-in is not configured on this server',
        code: 'github_device_flow_not_configured',
      });
    }
    // Reserve before awaiting GitHub, so order and baseline follow the click.
    const attempt = reserveDeviceAttempt(uid);
    try {
      const grant = await requestDeviceCode({ clientId });
      const flow = registerPendingFlow({ attempt, clientId, grant });
      if (!flow) {
        return res.status(409).json({
          error: 'A newer GitHub sign-in or connection change replaced this one.',
          code: 'github_device_flow_superseded',
        });
      }
      return res.json({
        flowId: flow.id,
        userCode: grant.userCode,
        verificationUri: grant.verificationUri,
        expiresIn: grant.expiresInSec,
        interval: grant.intervalSec,
      });
    } catch (err: unknown) {
      const msg = (err instanceof Error ? err.message : String(err)).split('\n')[0];
      console.warn(`[github-oauth] device start failed: ${msg}`);
      return res.status(502).json({ error: msg });
    }
  });

  router.post('/api/auth/github/device/poll', async (req: Request, res: Response) => {
    const uid = resolveOAuthUserId(req);
    if (!uid) return hubAuthRequired(res);
    const parsed = GithubDevicePollBody.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json(formatZodError(parsed.error));
    const flow = getPendingFlow(parsed.data.flowId, uid);
    if (!flow) return res.status(404).json({ error: 'Sign-in not found or expired' });
    if (!isFlowCurrent(flow)) {
      deletePendingFlow(flow.id);
      return res.json({ status: 'superseded' });
    }

    // Clients may poll faster than GitHub allows, or overlap requests; answer
    // from memory then. The reservation happens before any await, so only one
    // exchange per flow is ever in flight.
    const now = Date.now();
    if (flow.inFlight || now < flow.nextPollAtMs) {
      return res.json({ status: 'pending', interval: flow.intervalSec });
    }
    flow.inFlight = true;
    flow.nextPollAtMs = now + flow.intervalSec * 1000;
    try {
      const result = await pollDeviceToken({
        clientId: flow.clientId,
        deviceCode: flow.deviceCode,
      });
      if (result.kind === 'pending' || result.kind === 'slow_down') {
        if (result.kind === 'slow_down') noteSlowDown(flow, result.intervalSec);
        flow.nextPollAtMs = Date.now() + flow.intervalSec * 1000;
        flow.inFlight = false;
        if (!isFlowCurrent(flow)) return res.json({ status: 'superseded' });
        return res.json({ status: 'pending', interval: flow.intervalSec });
      }
      if (result.kind !== 'token') {
        deletePendingFlow(flow.id);
        return res.json({ status: result.kind });
      }
      const userInfo = await fetchUserInfo({ accessToken: result.token.access_token });
      // Cancelled, replaced by a newer sign-in, or GitHub connected or
      // disconnected another way since this flow started: drop the token.
      if (!isFlowCurrent(flow)) {
        deletePendingFlow(flow.id);
        return res.json({ status: 'superseded' });
      }
      deletePendingFlow(flow.id);
      if (
        !storeOAuthTokens(uid, userInfo.login, result.token, flow.startGeneration, flow.clientId)
      ) {
        return res.json({ status: 'superseded' });
      }
      return res.json({ status: 'connected', login: userInfo.login });
    } catch (err: unknown) {
      deletePendingFlow(flow.id);
      const msg = (err instanceof Error ? err.message : String(err)).split('\n')[0];
      console.warn(`[github-oauth] device poll failed: ${msg}`);
      return res.status(502).json({ error: msg });
    }
  });

  router.post('/api/auth/github/device/cancel', (req: Request, res: Response) => {
    const uid = resolveOAuthUserId(req);
    if (!uid) return hubAuthRequired(res);
    const parsed = GithubDevicePollBody.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json(formatZodError(parsed.error));
    cancelPendingFlow(parsed.data.flowId, uid);
    return res.json({ ok: true });
  });

  // gh CLI reuse. Local app only: on a hosted Hub the gh login is the
  // host's, and binding it to whoever asked would hand them its access.
  router.get('/api/auth/github/gh-cli', async (req: Request, res: Response) => {
    if (!isLocalBundledServer()) return res.status(404).json({ error: 'Not found' });
    const uid = resolveOAuthUserId(req);
    if (!uid) return hubAuthRequired(res);
    const token = await readGhCliToken();
    if (!token) return res.json({ available: false, login: null });
    try {
      const userInfo = await fetchUserInfo({ accessToken: token });
      return res.json({ available: true, login: userInfo.login });
    } catch {
      return res.json({ available: false, login: null });
    }
  });

  router.post('/api/auth/github/gh-cli', async (req: Request, res: Response) => {
    if (!isLocalBundledServer()) return res.status(404).json({ error: 'Not found' });
    const uid = resolveOAuthUserId(req);
    if (!uid) return hubAuthRequired(res);
    const generation = connectionGeneration(uid);
    const token = await readGhCliToken();
    if (!token) {
      return res.status(409).json({
        error: 'The GitHub CLI is not installed or not signed in on this computer.',
        code: 'gh_cli_not_signed_in',
      });
    }
    try {
      const userInfo = await fetchUserInfo({ accessToken: token });
      // gh's OAuth tokens do not expire and gh refreshes nothing, so store
      // no expiry. If the person runs `gh auth logout` the token is revoked
      // and they reconnect here.
      const stored = storeOAuthTokens(
        uid,
        userInfo.login,
        { access_token: token, token_type: 'bearer', scope: '' },
        generation,
      );
      if (!stored) return res.status(409).json(CONNECTION_CHANGED);
      return res.json({ ok: true, login: userInfo.login });
    } catch (err: unknown) {
      const msg = (err instanceof Error ? err.message : String(err)).split('\n')[0];
      return res.status(502).json({ error: msg });
    }
  });

  return router;
}

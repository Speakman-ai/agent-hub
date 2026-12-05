// Vite dev-server config for running INSIDE an Agent Hub session preview, to get
// live hot-module-reload of the agent-hub client against the session worktree.
//
// Activated by AGENT_HUB_PREVIEW=1, exported by `devServer.startCommand` in
// `.agent-hub/preview.json`. Returns null outside preview, so normal
// `npm run dev` / `npm run build` are completely unaffected — the gate is a
// single env var.
//
// ⚠️ REQUIRES Agent Hub **subdomain preview mode** (the app is served at the
// subdomain root, base `/`). In path-prefix mode the Hub proxy strips the mount
// and a dev server's absolute module URLs (/@vite/client) 404 → white screen.
// See ops/RUNBOOK-subdomain-preview-hmr.md.

export function isPreviewMode(env: any) {
  return env.AGENT_HUB_PREVIEW === '1';
}

/** Port the nested Agent Hub API binds when none is pinned. Mirrors `config.ts`. */
const DEFAULT_API_PORT = 3051;

/** Vite's normal local-dev port, and the fallback when `PORT` is absent. */
export const DEFAULT_PREVIEW_CLIENT_PORT = 3050;

/**
 * The internal hostname the Hub reaches the dev server over — both the
 * readiness probe and the preview proxy connect via
 * `AGENT_HUB_PREVIEW_HEALTH_HOST`, never the public subdomain. Vite MUST allow
 * it.
 *
 * Not necessarily fixed: under container-IP routing the dev-server runtime
 * injects the session container's own address, which is assigned when the
 * container is created and so cannot be pinned in any committed config. The
 * default covers the published-ports deployment, where the Hub goes through the
 * docker-host gateway.
 */
export function resolvePreviewUpstreamAllowedHost(env: any) {
  return (env.AGENT_HUB_PREVIEW_HEALTH_HOST || 'host.docker.internal').trim();
}

/**
 * Resolve Vite's `server.allowedHosts` for preview mode without resorting to a
 * blanket `true`. Order of precedence:
 *   1. AGENT_HUB_PREVIEW_ALLOWED_HOSTS — explicit override. `*`/`all` is an
 *      explicit opt-in to the unrestricted mode; otherwise a comma list.
 *   2. AGENT_HUB_PREVIEW_SUBDOMAIN_BASE — derive `.<base>`, which allows the
 *      base host and every `<id>.preview.<base>` session subdomain (Vite treats
 *      a leading-dot entry as "this host + all subdomains").
 *   3. Neither set — most restrictive. Vite still always allows localhost /
 *      loopback; unknown external Hosts are rejected until an operator opts in.
 *
 * In ALL non-`true` cases the upstream host (see
 * {@link resolvePreviewUpstreamAllowedHost}) is appended. The subdomain-base
 * entry only allows the *public* Host; but the Hub's preview proxy forwards the
 * *internal* upstream Host (`host.docker.internal`) it connects over. Vite 5
 * rejects any non-allow-listed Host with a 403 ("Blocked request. This host is
 * not allowed."). The readiness probe hides this by faking `Host: localhost`,
 * so the preview shows "ready" while every proxied iframe request 403s. Always
 * allowing the upstream host keeps the proxy path working too.
 *
 * Returns `true` only when explicitly requested.
 */
export function resolvePreviewAllowedHosts(env: any) {
  const upstreamHost = resolvePreviewUpstreamAllowedHost(env);
  const withUpstream = (hosts: any) => {
    if (upstreamHost && !hosts.includes(upstreamHost)) hosts.push(upstreamHost);
    return hosts;
  };

  const explicit = (env.AGENT_HUB_PREVIEW_ALLOWED_HOSTS || '').trim();
  if (explicit) {
    if (explicit === '*' || explicit === 'all') return true;
    return withUpstream(
      explicit
        .split(',')
        .map((h: any) => h.trim())
        .filter(Boolean),
    );
  }
  const base = (env.AGENT_HUB_PREVIEW_SUBDOMAIN_BASE || '').trim().replace(/^\.+/, '');
  const hosts = [];
  if (base) hosts.push(`.${base}`);
  return withUpstream(hosts);
}

export const PREVIEW_WATCH_IGNORED = ['**/.agent-hub-preview/**'];

/**
 * HMR transport settings — normally none.
 *
 * When `hmr.port` matches the dev-server port (the default), Vite's client
 * derives the WebSocket host, port, and protocol from the location it was
 * served from. Behind a same-origin proxy that forwards the upgrade, that
 * inference is already correct: a page served over `https://…/` dials
 * `wss://…/` on 443, and a plain-http Hub dials `ws://`.
 *
 * Pinning `clientPort: 443` / `protocol: 'wss'` — as this did — only matches
 * one deployment shape. Anywhere else (a local http Hub, a non-443 port) the
 * client dials an origin that doesn't exist and HMR silently dies, which is
 * indistinguishable from the proxy dropping the upgrade. Both knobs stay
 * available for deployments that genuinely terminate elsewhere, but nothing
 * is emitted unless an operator sets them.
 */
export function buildPreviewHmrConfig(env: any) {
  const clientPort = Number(env.AGENT_HUB_PREVIEW_HMR_CLIENT_PORT) || null;
  const protocol = (env.AGENT_HUB_PREVIEW_HMR_PROTOCOL || '').trim();
  if (!clientPort && !protocol) return {};
  return {
    hmr: {
      ...(protocol ? { protocol } : {}),
      ...(clientPort ? { clientPort } : {}),
    },
  };
}

/**
 * Build the Vite `server` config for preview/HMR mode, or null when not in a
 * session preview. Isolated from vite.config.js so tests skip its git spawn.
 */
export function buildPreviewServerConfig(env: any) {
  if (!isPreviewMode(env)) return null;

  // The dev-server runtime injects PORT from the PRIMARY portMap entry's
  // mapping (a pool-allocated host port). Binding anything else leaves the
  // readiness probe dialling a dead port until the budget expires.
  const port = Number(env.PORT) || DEFAULT_PREVIEW_CLIENT_PORT;
  // `npm run dev` also starts the nested Agent Hub API in the same env, so the
  // dev client talks same-origin and Vite proxies to it over loopback.
  // AGENT_HUB_PORT is what the nested API binds; keep the two in lockstep.
  const apiTarget =
    env.AGENT_HUB_PREVIEW_API_TARGET ||
    `http://127.0.0.1:${Number(env.AGENT_HUB_PORT) || DEFAULT_API_PORT}`;
  return {
    host: '0.0.0.0',
    port,
    // Vite 5 rejects requests whose Host isn't allow-listed. Restrict to the
    // `*.preview.<base>` session subdomains rather than a blanket `true` (the
    // dev server also proxies /api same-origin). See resolvePreviewAllowedHosts.
    allowedHosts: resolvePreviewAllowedHosts(env),
    ...buildPreviewHmrConfig(env),
    // Poll rather than rely on inotify so HMR stays reliable when the worktree
    // sits on a filesystem that drops change events.
    watch: { usePolling: true, interval: 300, ignored: PREVIEW_WATCH_IGNORED },
    proxy: {
      // `/api` includes the dedicated session-terminal WebSocket route, so it
      // must forward upgrade requests as well as ordinary REST traffic.
      '/api': devProxyEntry(apiTarget, { ws: true }),
      '/uploads': devProxyEntry(apiTarget),
      '/design-files': devProxyEntry(apiTarget),
      // The nested app opens a same-origin WebSocket at `/ws` for live chat
      // streaming and real-time updates. Without `ws: true` Vite would not
      // upgrade it to the nested API, so the preview would load but never
      // stream. Distinct from Vite's own HMR socket (config above).
      '/ws': devProxyEntry(apiTarget, { ws: true }),
    },
  };
}

/**
 * One Vite proxy entry to the API. `xfwd` adds X-Forwarded-For with the real
 * peer address: the API sees every proxied request on a loopback socket, and
 * in local mode (desktop, `dev:local`) it must still tell a browser on this
 * machine from another device reaching the dev server, which listens on all
 * interfaces. The Host header cannot do that, since the caller sets it.
 */
export function devProxyEntry(target: string, opts: { ws?: boolean } = {}) {
  return { target, xfwd: true, ...(opts.ws ? { ws: true } : {}) };
}

/** Proxy table for plain `npm run dev:client` (and Electron dev). */
export function buildDevApiProxy(apiPort: string | number | undefined) {
  if (!apiPort) return undefined;
  const target = `http://localhost:${apiPort}`;
  return {
    '/api': devProxyEntry(target),
    '/uploads': devProxyEntry(target),
    // Design Studio + PDF export fetch `/design-files/*` from the Vite origin
    // (Electron dev loads :3050). Without this proxy, requests never reach
    // Express on the API port.
    '/design-files': devProxyEntry(target),
  };
}

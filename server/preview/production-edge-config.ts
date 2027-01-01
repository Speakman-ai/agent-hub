/**
 * The whole configuration of the production edge, as Caddy JSON. The edge keeps the
 * last one it was given on its own disk and needs nothing else to serve: which
 * hostnames there are, where each app is, and for which names it may hold a
 * certificate.
 *
 * Certificates are asked for from the explicit list in `tls.certificates.automate`,
 * never on demand, so a stranger who points a name at the edge causes no request to
 * the certificate authority. A name that leaves the list is no longer renewed.
 *
 * What each part does: `docs/deployment/production-edge.md`.
 */
import { createHash } from 'crypto';
import {
  HUB_COOKIE_PREFIXES,
  HUB_CREDENTIAL_SHAPES,
  HUB_HEADER_PREFIXES,
} from '../hub-credentials.js';
import { UNSUBSCRIBE_PATH } from '../mail-relay/mail-rules.js';

export interface EdgeLimits {
  /** Requests per second to one app, all visitors together. */
  appPerSecond: number;
  /** Requests per second of one visitor to one app, averaged over ten seconds. */
  visitorPerSecond: number;
  maxBodyMb: number;
}

export interface EdgeApp {
  orgId: string;
  projectId: string;
  /** Its name under the apps base. */
  label: string;
  /** Null while nothing runs: visitors get the status page. */
  upstream: { host: string; port: number } | null;
  /** Hostnames whose DNS points here. */
  domains: Array<{
    hostname: string;
    /** Redirect to this name instead of serving the app. */
    redirectTo: string | null;
  }>;
  /** The custom domain the built-in address redirects to, once that one works. */
  primary: string | null;
  /** The path of its sign-up page, for counting. Null while it has none that can be counted. */
  signUpPath?: string | null;
}

export interface EdgeConfigInput {
  appsBase: string;
  acme: { email: string; directory: string };
  /** Where the wildcard certificate's DNS record is written. */
  route53: { zoneId: string; region: string };
  limits: EdgeLimits;
  /** The Hub's secrets that have no shape, as `hubSecretFingerprints` gives them. */
  hubSecrets: { salt: string; fingerprints: readonly string[] };
  apps: readonly EdgeApp[];
  /** Where unsubscribe links of the apps' announcements are answered. Left out without email. */
  unsubscribe?: { host: string; port: number } | null;
  /** Send request lines to the visit counter, which the edge has to have. */
  countVisits?: boolean;
}

/** Ports of apps on their hosts, which the network opens to the edge alone. */
export { APP_PORT_RANGE } from './production-app-ports.js';

const VISITOR_WINDOW_SECONDS = 10;
/** A WebSocket survives a changed configuration for this long. */
const STREAM_CLOSE_DELAY = '1h';

type Json = Record<string, unknown>;

/** Only the edge says who the visitor is and what they asked for. */
const DROPPED_HEADERS = [
  // Many app servers read an underscore as a dash, so `X_Forwarded_For` would count as
  // the other. nginx drops such names too.
  '*_*',
  'X-Forwarded*',
  'Forwarded',
  'X-Real-Ip',
  'X-Client-Ip',
  'X-Cluster-Client-Ip',
  'X-Original-*',
  'X-Rewrite-Url',
  'True-Client-Ip',
  'Cf-Connecting-Ip',
  'Fastly-Client-Ip',
  'Client-Ip',
  'X-Envoy-*',
  'Fly-Client-Ip',
  'Proxy',
];

/** Query parameters that carry a way in. The rest stay, for counting where visitors come from. */
const UNLOGGED_QUERY = [
  ...['token', 'access_token', 'refresh_token', 'id_token', 'code', 'state', 'session', 'sid'],
  ...['accessToken', 'apiKey', 'ticket'],
  ...['key', 'api_key', 'apikey', 'password', 'secret', 'signature', 'sig', 'otp', 'email'],
];

const page = (title: string, text: string): string =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${title}</title><style>body{font:16px/1.5 system-ui,sans-serif;margin:0;min-height:100vh;display:grid;place-items:center;color:#222;background:#fafafa}main{max-width:28rem;padding:2rem;text-align:center}h1{font-size:1.4rem}</style></head><body><main><h1>${title}</h1><p>${text}</p></main></body></html>`;

function answer(status: number, title: string, text: string): Json {
  return {
    handler: 'static_response',
    status_code: status,
    headers: {
      'Content-Type': ['text/html; charset=utf-8'],
      'Cache-Control': ['no-store'],
    },
    body: page(title, text),
  };
}

const DOWN = answer(503, 'Not available right now', 'Please try again in a few minutes.');

/** Its requests are not logged: a flood would fill the log with nothing else. */
const UNLOGGED: Json = { handler: 'vars', log_skip: true };

/**
 * Browsers keep a permanent redirect, and which name leads to which can change: a
 * removed domain brings the built-in address back, and the bare and `www` names can
 * change places. A kept one would then lead visitors in a circle.
 */
const redirect = (to: string): Json => ({
  handler: 'static_response',
  status_code: 307,
  headers: { Location: [`https://${to}{http.request.uri}`], 'Cache-Control': ['no-store'] },
});

/**
 * Take out every credential of the Hub, wherever it stands in the request
 * (`ops/edge/hubcredentials`). What counts as one is `hub-credentials.ts`.
 */
const withoutHubCredentials = ({ salt, fingerprints }: EdgeConfigInput['hubSecrets']): Json => ({
  handler: 'hub_credentials',
  shapes: HUB_CREDENTIAL_SHAPES,
  digests: fingerprints,
  salt,
  cookies: HUB_COOKIE_PREFIXES,
  headers: HUB_HEADER_PREFIXES,
});

function limitedTo(limits: EdgeLimits, app: EdgeApp): Json[] {
  const id = `${app.orgId}/${app.projectId}`;
  // Two handlers, so what is refused to one visitor does not count against the app.
  return [
    {
      handler: 'rate_limit',
      rate_limits: {
        [`visitor/${id}`]: {
          key: '{http.request.remote.host}',
          window: `${VISITOR_WINDOW_SECONDS}s`,
          max_events: limits.visitorPerSecond * VISITOR_WINDOW_SECONDS,
        },
      },
    },
    {
      handler: 'rate_limit',
      rate_limits: { [`app/${id}`]: { key: 'app', window: '1s', max_events: limits.appPerSecond } },
    },
  ];
}

function proxy(upstream: { host: string; port: number }): Json {
  return {
    handler: 'reverse_proxy',
    upstreams: [{ dial: `${upstream.host}:${upstream.port}` }],
    transport: { protocol: 'http', dial_timeout: '3s', response_header_timeout: '5m' },
    // A container that is started again on its host is back within seconds.
    load_balancing: { try_duration: '3s', try_interval: '250ms' },
    stream_close_delay: STREAM_CLOSE_DELAY,
    // X-Forwarded-For, -Host and -Proto are set by the proxy itself.
    headers: { request: { set: { 'X-Real-Ip': ['{http.request.remote.host}'] } } },
  };
}

/** Where the visit counter listens, as Caddy sees it. */
const VISIT_SOCKET = '/run/edge-visits/counter.sock';

/** Headers the counter needs, by field. Caddy fills in a value only when it is one placeholder. */
const VISIT_HEADERS = {
  agent: 'User-Agent',
  mode: 'Sec-Fetch-Mode',
  dest: 'Sec-Fetch-Dest',
  // Something is loaded that nobody opened yet.
  sec_purpose: 'Sec-Purpose',
  purpose: 'Purpose',
  next_prefetch: 'Next-Router-Prefetch',
};

/** What only the counter gets and the stored log does not. */
const VISIT_FIELDS = [...Object.keys(VISIT_HEADERS), 'hosts', 'sign_up', 'sent_on'];

/** What the counter needs beside the request log (`RequestLine` in `visit-counter.ts`). */
function visitFields(input: EdgeConfigInput, app: EdgeApp): Json[] {
  if (!input.countVisits) return [];
  const hosts = [`${app.label}.${input.appsBase}`, ...app.domains.map((d) => d.hostname)];
  return [
    ...Object.entries(VISIT_HEADERS).map(([key, name]) => [key, `{http.request.header.${name}}`]),
    ['hosts', hosts.join(' ')],
    ['sign_up', app.signUpPath ?? ''],
  ].map(([key, value]) => ({ handler: 'log_append', key, value }));
}

/** The visit goes on at another address, where it is counted. */
const SENT_ON: Json = { handler: 'log_append', key: 'sent_on', value: 'yes' };

function appRoutes(input: EdgeConfigInput, app: EdgeApp): Json[] {
  const named: Json[] = [
    { handler: 'log_append', key: 'org', value: app.orgId },
    { handler: 'log_append', key: 'project', value: app.projectId },
    { handler: 'headers', response: { deferred: true, delete: ['Server', 'Via'] } },
    ...limitedTo(input.limits, app),
    // Everything below sees the request without credentials of the Hub. What reads,
    // answers, logs or passes on any of it belongs there, since a handler can answer
    // without calling the next one, as the size limit does.
    withoutHubCredentials(input.hubSecrets),
    { handler: 'log_append', key: 'uri', value: '{http.request.uri}' },
    { handler: 'log_append', key: 'referrer', value: '{http.request.header.Referer}' },
    ...visitFields(input, app),
    { handler: 'request_body', max_size: input.limits.maxBodyMb * 1024 * 1024 },
  ];
  const route = (host: string, handle: Json[]): Json => ({
    match: [{ host: [host] }],
    handle: [{ handler: 'subroute', routes: [{ handle: [...named, ...handle] }] }],
    terminal: true,
  });
  const serve = app.upstream
    ? [{ handler: 'headers', request: { delete: DROPPED_HEADERS } }, proxy(app.upstream)]
    : [DOWN];
  const sendTo = (name: string) => [...(input.countVisits ? [SENT_ON] : []), redirect(name)];
  const builtIn = `${app.label}.${input.appsBase}`;
  return [
    route(builtIn, app.primary ? sendTo(app.primary) : serve),
    ...app.domains.map((d) => route(d.hostname, d.redirectTo ? sendTo(d.redirectTo) : serve)),
  ];
}

/**
 * The unsubscribe links in announcements of the apps, on every address an app has. They
 * go to the mail relay and never to the app, which could ignore them or be down. Before
 * the routes of the apps, because such a request may not be redirected. The link says
 * who unsubscribes, so it is not logged.
 */
function unsubscribeRoutes({ appsBase, apps, unsubscribe }: EdgeConfigInput): Json[] {
  if (!unsubscribe || !apps.length) return [];
  const hosts = apps.flatMap((a) => [
    `${a.label}.${appsBase}`,
    ...a.domains.map((d) => d.hostname),
  ]);
  const limit = { key: '{http.request.remote.host}', window: '10s', max_events: 50 };
  return [
    {
      match: [{ host: hosts.sort(), path: [`${UNSUBSCRIBE_PATH}*`] }],
      handle: [
        UNLOGGED,
        { handler: 'rate_limit', rate_limits: { unsubscribe: limit } },
        { handler: 'request_body', max_size: 16 * 1024 },
        {
          handler: 'headers',
          request: { delete: [...DROPPED_HEADERS, 'Cookie', 'Authorization'] },
        },
        proxy(unsubscribe),
      ],
      terminal: true,
    },
  ];
}

const byText = <T>(list: readonly T[], key: (item: T) => string): T[] =>
  [...list].sort((a, b) => (key(a) < key(b) ? -1 : 1));

/** Every name the edge may hold a certificate for. */
export function certificateNames(input: Pick<EdgeConfigInput, 'appsBase' | 'apps'>): string[] {
  return [
    input.appsBase,
    `*.${input.appsBase}`,
    ...input.apps.flatMap((a) => a.domains.map((d) => d.hostname)).sort(),
  ];
}

/** Fields of a request line that nobody gets. */
const DROPPED_FIELDS = [
  ...['request>remote_port', 'request>client_ip', 'request>headers', 'request>tls'],
  ...['resp_headers', 'user_id'],
  // As it came in. `uri` has it without credentials of the Hub.
  'request>uri',
];

function requestEncoder(dropped: readonly string[]): Json {
  return {
    format: 'filter',
    wrap: { format: 'json', time_format: 'rfc3339_nano' },
    fields: {
      ...Object.fromEntries(dropped.map((field) => [field, { filter: 'delete' }])),
      uri: {
        filter: 'query',
        actions: UNLOGGED_QUERY.map((parameter) => ({ type: 'delete', parameter })),
      },
      referrer: { filter: 'regexp', regexp: '[?#].*$', value: '' },
    },
  };
}

export function buildEdgeConfig(input: EdgeConfigInput): Json {
  const { appsBase, acme, route53 } = input;
  const apps = byText(input.apps, (a) => a.label);
  const own = [appsBase, `*.${appsBase}`];
  const issuer = { module: 'acme', ca: acme.directory, email: acme.email };
  const hosts = [...own, ...apps.flatMap((a) => a.domains.map((d) => d.hostname))];
  const nothingHere = {
    handle: [UNLOGGED, answer(404, 'Nothing here', 'There is no app at this address.')],
  };
  const failed = (status: number, title: string, text: string): Json => ({
    match: [{ expression: `{http.error.status_code} == ${status}` }],
    handle: [...(status === 429 ? [UNLOGGED] : []), answer(status, title, text)],
    terminal: true,
  });

  return {
    // A socket on the machine itself. There is no port to reach.
    admin: { listen: 'unix//run/edge/admin.sock', config: { persist: true } },
    storage: { module: 'file_system', root: '/data/caddy' },
    logging: {
      logs: {
        // Certificates, configuration and start. What Caddy says about single requests
        // names the visitor, once for each one that is refused, and what is worth
        // knowing about those is in the request log.
        default: {
          writer: { output: 'stderr' },
          exclude: ['http.log', 'http.handlers', 'http.stdlib', 'events'],
        },
        access: {
          writer: { output: 'stdout' },
          include: ['http.log.access'],
          // Nothing that says who the visitor is.
          encoder: requestEncoder([
            ...DROPPED_FIELDS,
            'request>remote_ip',
            ...(input.countVisits ? VISIT_FIELDS : []),
          ]),
        },
        // Has the address, so it goes to the counter's memory and is written nowhere.
        ...(input.countVisits && {
          visits: {
            writer: { output: 'visit_stream', socket: VISIT_SOCKET },
            include: ['http.log.access'],
            encoder: requestEncoder(DROPPED_FIELDS),
          },
        }),
      },
    },
    apps: {
      tls: {
        certificates: { automate: certificateNames({ appsBase, apps }) },
        automation: {
          policies: [
            {
              subjects: own,
              issuers: [
                {
                  ...issuer,
                  challenges: {
                    dns: {
                      provider: {
                        name: 'route53',
                        region: route53.region,
                        hosted_zone_id: route53.zoneId,
                      },
                    },
                  },
                },
              ],
            },
            { issuers: [issuer] },
          ],
        },
      },
      http: {
        grace_period: '30s',
        servers: {
          // Also answers the certificate authority's checks.
          plain: {
            listen: [':80'],
            protocols: ['h1'],
            read_header_timeout: '10s',
            automatic_https: { disable: true },
            routes: [
              {
                match: [{ host: hosts }],
                handle: [redirect('{http.request.host}')],
                terminal: true,
              },
              { handle: [{ handler: 'static_response', abort: true }] },
            ],
          },
          edge: {
            listen: [':443'],
            // No HTTP/3, so no UDP port is open.
            protocols: ['h1', 'h2'],
            read_header_timeout: '10s',
            idle_timeout: '2m',
            max_header_bytes: 65536,
            automatic_https: { disable: true },
            tls_connection_policies: [{}],
            logs: {},
            routes: [
              ...unsubscribeRoutes(input),
              ...apps.flatMap((app) => appRoutes(input, app)),
              nothingHere,
            ],
            errors: {
              routes: [
                failed(429, 'Too many requests', 'Please wait a moment and try again.'),
                failed(413, 'Too large', 'What you sent is larger than this site accepts.'),
                { handle: [DOWN] },
              ],
            },
          },
        },
      },
    },
  };
}

/** Changes exactly when the edge has something new to load. */
const edgeConfigVersion = (body: string): string =>
  createHash('sha256').update(body).digest('hex').slice(0, 32);

/**
 * The text the edge gets. Its version is in it as Caddy's `@id`, which Caddy ignores,
 * keeps on disk and gives back with the configuration it runs. So the edge can read there
 * which one that is.
 */
export function edgeConfigText(config: Json): { version: string; body: string } {
  const version = edgeConfigVersion(JSON.stringify(config));
  return { version, body: JSON.stringify({ '@id': version, ...config }) };
}

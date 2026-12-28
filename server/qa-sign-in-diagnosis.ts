/**
 * Why signing in to a QA environment did not work, from what its browser
 * recorded. The environment is reached over plain HTTP on a port that changes
 * every time, which breaks two things apps commonly rely on: session cookies
 * marked `Secure`, which the browser then drops, and fixed lists of allowed
 * hosts or origins. Both look like a wrong password to the person signing in.
 *
 * The rules are ordered by how much each piece of evidence proves: the app
 * naming its own host or origin check, a server error of the login itself, the
 * app naming the credentials, a cookie that was set and never came back, then the
 * bare status of the login request. A page can show "Invalid credentials" for any
 * login that fails, so a server error comes before what it says.
 */
import { isLoopbackHost } from './loopback-host.js';
import { recordedPreviewTraffic } from './browser-devtools.js';
import type { CaptureHeaders, NetworkRecord } from '../shared/utils/devtoolsCapture.js';
import type { QaSignInBlocker } from '../shared/utils/qaReadiness.js';

const MAX_BODIES = 6;
const MAX_BODY_BYTES = 4_000;
const BODY_LIMIT_MS = 3_000;

/** One response of the app. No cookie values and no request bodies. */
export interface SignInExchange {
  /** The browser record it comes from; later ones are higher. */
  id: number;
  method: string;
  /** Path only. */
  path: string;
  status: number | null;
  corsError: string | null;
  /** Start of the body, for refusals only. */
  body: string;
}

/** Words of a path, split at punctuation and camel case, each between spaces. */
const pathWords = (path: string): string =>
  ` ${path
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .join(' ')} `;

/** About a login that exists already, or another thing than signing in. */
const NOT_SIGN_IN_RE =
  / (?:log ?out|log ?off|sign ?out|sign ?off|sign ?up|register|refresh|renew|revoke|forgot|reset|csrf|xsrf|events?|metrics|analytics|telemetry|attempts?|history) /;
const SIGN_IN_RE = / (?:\w*log ?(?:in|on)|\w*sign ?(?:in|on)|authenticate) /;
/** The usual routes of a login that is not called one: only as the end of a path. */
const MAYBE_SIGN_IN_RE =
  /\/(?:auth|oauth2?|sessions?|tokens?|jwt|auth\/(?:\w+\/)*(?:local|ldap|password|credentials))\/?$/i;

/** How surely a request is an attempt to sign in: 2 by its name, 1 maybe, 0 not. */
function signInRank({ method, path }: Pick<SignInExchange, 'method' | 'path'>): 0 | 1 | 2 {
  const words = pathWords(path);
  if (method !== 'POST' || NOT_SIGN_IN_RE.test(words)) return 0;
  if (SIGN_IN_RE.test(words)) return 2;
  return MAYBE_SIGN_IN_RE.test(path) ? 1 : 0;
}

/** The last answered attempt to sign in, among those that are most surely one. */
export function newestSignIn(answered: readonly SignInExchange[]): SignInExchange | null {
  const newestFirst = [...answered].reverse();
  const ranked = (rank: 1 | 2) => newestFirst.find((r) => signInRank(r) === rank);
  return ranked(2) ?? ranked(1) ?? null;
}

export interface SignInEvidence {
  /** Cookies set as `Secure` over plain HTTP that no request carried. */
  droppedCookies: string[];
  refused: SignInExchange[];
  /** Absolute redirects from the app to another origin. */
  redirectedTo: string[];
  /** The last sign-in the app answered, whatever it answered. */
  signIn: SignInExchange | null;
  consoleErrors: string[];
}

const header = (headers: CaptureHeaders, name: string): string =>
  Object.entries(headers).find(([k]) => k.toLowerCase() === name)?.[1] ?? '';

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

function pathOf(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}

/** `Set-Cookie` lines as the recorder keeps them: one per line, values masked. */
function secureCookieNames(setCookie: string): string[] {
  return setCookie.split('\n').flatMap((line) => {
    const [pair = '', ...attrs] = line.split(';').map((p) => p.trim());
    const name = pair.split('=')[0]!.trim();
    return name && attrs.some((a) => a.toLowerCase() === 'secure') ? [name] : [];
  });
}

const cookieNames = (cookie: string): string[] =>
  cookie.split(';').map((p) => p.split('=')[0]!.trim());

/** Pure part of {@link collectSignInEvidence}: everything but the bodies. */
export function readSignInTraffic(
  requests: readonly NetworkRecord[],
  origin: string,
): Omit<SignInEvidence, 'consoleErrors'> {
  const own = requests.filter((r) => originOf(r.url) === origin);
  // Chromium keeps `Secure` cookies of a loopback address, plain HTTP or not.
  const drops = origin.startsWith('http:') && !isLoopbackHost(new URL(origin).hostname);

  const set = new Set<string>();
  const sent = new Set<string>();
  const redirectedTo = new Set<string>();
  for (const r of requests) {
    for (const hop of [...r.redirects, r]) {
      if (originOf(hop.url) !== origin) continue;
      for (const name of secureCookieNames(header(hop.responseHeaders, 'set-cookie'))) {
        set.add(name);
      }
      const location = header(hop.responseHeaders, 'location');
      const target = /^https?:/i.test(location) ? originOf(location) : null;
      if (target && target !== origin) redirectedTo.add(target);
    }
  }
  for (const r of own) {
    for (const name of cookieNames(header(r.requestHeaders, 'cookie'))) sent.add(name);
  }
  // Setting one without the flag as well makes it work, so it has to be missing.
  const droppedCookies = drops ? [...set].filter((name) => !sent.has(name)) : [];

  const exchange = (r: NetworkRecord): SignInExchange => ({
    id: r.id,
    method: r.method,
    path: pathOf(r.url),
    status: r.status,
    corsError: r.failure?.corsError ?? null,
    body: '',
  });
  const refused = own.filter((r) => (r.status ?? 0) >= 400 || r.failure?.corsError).map(exchange);
  const answered = requests.flatMap((r) => [
    // A form login that redirects is recorded under the page it leads to.
    ...r.redirects
      .filter((hop) => hop.method && originOf(hop.url) === origin)
      .map((hop) => ({
        ...exchange(r),
        method: hop.method!,
        path: pathOf(hop.url),
        status: hop.status,
      })),
    // The same object as in `refused`, which gets its body later.
    ...(originOf(r.url) === origin && r.status
      ? [refused.find((e) => e.id === r.id) ?? exchange(r)]
      : []),
  ]);
  return {
    droppedCookies,
    redirectedTo: [...redirectedTo],
    refused,
    signIn: newestSignIn(answered),
  };
}

/**
 * What the browser recorded, or only what came after the record `sinceId`. Null
 * when it was not recorded. Never throws.
 */
export async function collectSignInEvidence(
  browserId: string,
  origin: string,
  sinceId = 0,
): Promise<(SignInEvidence & { lastId: number }) | null> {
  try {
    const traffic = recordedPreviewTraffic(browserId, origin);
    if (!traffic) return null;
    const requests = traffic.requests.filter((r) => r.id > sinceId);
    const read = readSignInTraffic(requests, origin);
    const bodies = Promise.all(
      // The sign-in that failed, and the newest others.
      read.refused
        .filter((r, i, all) => r === read.signIn || i >= all.length - MAX_BODIES)
        .map(async (r) => {
          r.body = (await traffic.readBody(r.id, MAX_BODY_BYTES).catch(() => null)) ?? '';
        }),
    );
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      bodies,
      new Promise((resolve) => (timer = setTimeout(resolve, BODY_LIMIT_MS))),
    ]);
    clearTimeout(timer);
    return {
      ...read,
      consoleErrors: traffic.consoleErrors,
      lastId: requests.reduce((max, r) => Math.max(max, r.id), sinceId),
    };
  } catch (err) {
    console.warn(`[qa-readiness] reading the sign-in evidence of ${browserId} failed:`, err);
    return null;
  }
}

const ALLOW_LIST_RE =
  /invalid host header|disallowed ?host|host(?:name)? .{0,80}(?:is )?not (?:allowed|permitted|in)|not an allowed host|blocked (?:hosts?|request)|allowed_?hosts|origin checking failed|(?:invalid|untrusted|disallowed|forbidden|unauthorized) origin|origin .{0,80}not (?:allowed|trusted|permitted)|not match any trusted origins|trusted_?origins|invalid server actions request/i;
const CREDENTIALS_RE =
  /(?:invalid|incorrect|wrong|bad) (?:user ?name|email|login|password|credentials?)|password (?:is )?(?:incorrect|invalid|wrong)|(?:user|account|email)(?: \S+)? (?:not found|does not exist)|(?:no|unable to find an?) (?:such )?(?:user|account)|credentials do not match|unable to log in with provided credentials|please enter a correct|invalid_credentials|credentialssignin/i;

/**
 * How the app answered the newest sign-in: `refused` when it said no to the
 * account, `server_error` when the login itself is broken or still starting.
 * Null when the traffic does not show it; the word of the QA agent stands then.
 */
export function signInAnswer(
  evidence: SignInEvidence | null,
  message: string | null,
): 'refused' | 'server_error' | null {
  if (brokenSignIn(evidence)) return 'server_error';
  if (message && CREDENTIALS_RE.test(message)) return 'refused';
  const last = evidence?.signIn;
  return last && (last.status === 401 || CREDENTIALS_RE.test(last.body)) ? 'refused' : null;
}

/** The last sign-in, when it ended in a server error. */
function brokenSignIn(evidence: SignInEvidence | null): SignInExchange | null {
  const last = evidence?.signIn;
  return last && (last.status ?? 0) >= 500 ? last : null;
}

interface Hint {
  match: RegExp;
  setting: string;
}

const COOKIE_HINTS: Hint[] = [
  {
    match: /^(sessionid|csrftoken)$/,
    setting: '`SESSION_COOKIE_SECURE` and `CSRF_COOKIE_SECURE` to False (Django)',
  },
  {
    match: /next-auth|authjs/,
    setting:
      '`NEXTAUTH_URL` / `AUTH_URL` to an http address, or `useSecureCookies: false` (Auth.js)',
  },
  { match: /better-auth/, setting: '`advanced.useSecureCookies: false` (Better Auth)' },
  { match: /^(laravel_session|XSRF-TOKEN)$/, setting: '`SESSION_SECURE_COOKIE=false` (Laravel)' },
  { match: /^connect\.sid$/, setting: '`cookie.secure: false` (express-session)' },
  { match: /^_\w+_session$/, setting: '`config.force_ssl = false` (Rails)' },
];
const ALLOW_LIST_HINTS: Hint[] = [
  { match: /origin checking failed|csrf_trusted/i, setting: '`CSRF_TRUSTED_ORIGINS` (Django)' },
  { match: /disallowed ?host|ALLOWED_HOSTS/i, setting: '`ALLOWED_HOSTS` (Django)' },
  { match: /server\.allowedHosts|vite/i, setting: '`server.allowedHosts` (Vite)' },
  { match: /blocked hosts?/i, setting: '`config.hosts` (Rails)' },
  { match: /invalid host header/i, setting: '`devServer.allowedHosts` (webpack)' },
  { match: /server actions/i, setting: '`serverActions.allowedOrigins` (Next.js)' },
  { match: /invalid origin/i, setting: 'the trusted origins of the sign-in library' },
];

const list = (names: readonly string[]) => names.map((n) => `\`${n}\``).join(', ');

export interface SignInDiagnosis {
  /** Null when the evidence does not settle it. */
  blocker: QaSignInBlocker | null;
  detail: string;
  nextStep: string;
}

function allowList(proof: string, seen: string): SignInDiagnosis {
  const hint = ALLOW_LIST_HINTS.find((h) => h.match.test(proof))?.setting;
  return {
    blocker: 'allow_list',
    detail: `The app refused the QA environment's address because of a fixed list of allowed hosts or origins. ${seen}`,
    nextStep: `The address changes with every QA environment, so relax the host or origin check for QA: ${
      hint ? `set ${hint} to accept any host` : 'accept any host, or the one the request came in on'
    }. Do it through an environment variable that only QA sets.`,
  };
}

/** The first line that says why, short enough for a sentence. */
function quote(text: string, match: RegExp): string {
  const plain = text
    .replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>|<[^>]+>/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const at = plain.search(match);
  const from = Math.max(0, at - 60);
  return `"${plain.slice(from, from + 200).trim()}"`;
}

/**
 * Decide what blocked the sign-in. `message` is what the QA agent read on the
 * page; it only matters where the recorded traffic is silent.
 */
export function diagnoseSignIn(
  evidence: SignInEvidence | null,
  message: string | null,
): SignInDiagnosis {
  const ev: SignInEvidence = evidence ?? {
    droppedCookies: [],
    refused: [],
    redirectedTo: [],
    signIn: null,
    consoleErrors: [],
  };
  const said = [...ev.refused.map((r) => r.body), ...ev.consoleErrors, message ?? ''].filter(
    Boolean,
  );

  const refusedHost = said.find((t) => ALLOW_LIST_RE.test(t));
  if (refusedHost) {
    return allowList(refusedHost, `It said: ${quote(refusedHost, ALLOW_LIST_RE)}`);
  }
  const cors = ev.refused.find((r) => r.corsError);
  if (cors) {
    return allowList(
      cors.corsError!,
      `The browser blocked ${cors.method} ${cors.path}: ${cors.corsError}.`,
    );
  }
  const fixed = ev.redirectedTo.find((o) => isLoopbackHost(new URL(o).hostname));
  if (fixed) {
    return {
      blocker: 'allow_list',
      detail: `The app sends the browser to its configured address, ${fixed}, which is not where QA reaches it.`,
      nextStep:
        'Let the app build its links and redirects from the host of the request in QA, or use relative ones, instead of a fixed base URL setting.',
    };
  }
  const broken = brokenSignIn(ev);
  if (broken) return unsettled(broken, message);
  const wrong = said.find((t) => CREDENTIALS_RE.test(t));
  if (wrong) {
    return {
      blocker: 'wrong_password',
      detail: `The app did not accept the test account. It said: ${quote(wrong, CREDENTIALS_RE)}`,
      nextStep:
        'Make the seed create the login saved under Test accounts, or save the username and password the seed creates.',
    };
  }
  if (ev.droppedCookies.length > 0) {
    const hint = COOKIE_HINTS.find((h) => ev.droppedCookies.some((n) => h.match.test(n)))?.setting;
    return {
      blocker: 'secure_cookie',
      detail: `The app marks ${list(ev.droppedCookies)} as \`Secure\`. The QA environment is served over plain HTTP, so the browser dropped it and the sign-in did not last.`,
      nextStep: `Turn off the \`Secure\` flag of the session cookie for QA${
        hint ? `: set ${hint}` : ', usually a cookie or session setting of the web framework'
      }. Do it through an environment variable that only QA sets.`,
    };
  }
  const post = ev.refused.find((r) => r.method === 'POST' && r.status === 401);
  if (post) {
    return {
      blocker: 'wrong_password',
      detail: `The app answered the sign-in (POST ${post.path}) with 401.`,
      nextStep:
        'Make the seed create the login saved under Test accounts, or save the username and password the seed creates.',
    };
  }
  return unsettled(ev.refused.at(-1), message);
}

/** What was seen, without a cause. */
function unsettled(seen: SignInExchange | undefined, message: string | null): SignInDiagnosis {
  return {
    blocker: null,
    detail: [
      'Signing in did not work.',
      message ? `The page showed: "${message.trim().slice(0, 300)}"` : '',
      seen ? `${seen.method} ${seen.path} answered ${seen.status ?? 'nothing'}.` : '',
    ]
      .filter(Boolean)
      .join(' '),
    nextStep:
      'Sign in with the test account in a dev preview of the same commit, and fix what the app reports there.',
  };
}

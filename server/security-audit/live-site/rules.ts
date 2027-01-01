/**
 * What the live site check looks for, and how to repair it in the app's repository.
 *
 * The recommended values are those of the OWASP HTTP Headers and Content Security Policy
 * cheat sheets (cheatsheetseries.owasp.org) and of MDN's guides on secure cookies and on
 * Strict-Transport-Security (developer.mozilla.org).
 *
 * Rules whose id starts with `tls-` are about the certificate, which Agent Hub issues and
 * renews itself (`isHubManagedRule` in `shared/utils/securityScanner.ts`).
 */
import type { Severity } from '../types.js';

export interface LiveSiteRule {
  severity: Severity;
  title: string;
  /** What is wrong and what can come of it. */
  why: string;
  fix: string;
  controls: string[];
}

const TRANSMISSION = ['SOC2-CC6.7'];
const BOUNDARY = ['SOC2-CC6.6'];
const ACCESS = ['SOC2-CC6.1'];

const rules = {
  'tls-certificate-invalid': {
    severity: 'critical',
    title: 'The certificate of the site is not valid',
    why: 'Browsers show visitors a warning instead of the app.',
    fix: 'Agent Hub issues this certificate, so nothing in the repository repairs it. Open Custom domain in the project settings and check that its DNS records are right.',
    controls: TRANSMISSION,
  },
  'tls-certificate-expiring': {
    severity: 'medium',
    title: 'The certificate of the site expires soon',
    why: 'Agent Hub renews certificates well before this, so the renewal is not working.',
    fix: 'Agent Hub renews this certificate, so nothing in the repository repairs it. Open Custom domain in the project settings and check that its DNS records are right.',
    controls: TRANSMISSION,
  },
  'http-not-redirected': {
    severity: 'medium',
    title: 'The site answers over plain HTTP',
    why: 'A page asked for over http:// is answered there, so others on the network can read and change it.',
    fix: 'Answer every http:// request with a permanent redirect (308 or 301) to the same address on https://. Behind a proxy, read X-Forwarded-Proto.',
    controls: TRANSMISSION,
  },
  'hsts-missing': {
    severity: 'medium',
    title: 'No Strict-Transport-Security header (HSTS)',
    why: 'Without it a browser may try plain HTTP first, where the connection can be taken over.',
    fix: 'Send "Strict-Transport-Security: max-age=31536000; includeSubDomains" with every HTTPS answer of the app, for example in the middleware that sets its headers. Leave includeSubDomains out when another subdomain still needs plain HTTP.',
    controls: TRANSMISSION,
  },
  'hsts-short': {
    severity: 'low',
    title: 'Strict-Transport-Security is set for less than a year',
    why: 'A browser forgets to insist on HTTPS once the time is over.',
    fix: 'Raise max-age of the Strict-Transport-Security header to at least 31536000 (one year).',
    controls: TRANSMISSION,
  },
  'csp-missing': {
    severity: 'medium',
    title: 'No Content-Security-Policy header',
    why: 'If text from a visitor ever reaches a page as code, nothing stops the browser from running it.',
    fix: `Send a Content-Security-Policy header. Start with "default-src 'self'; frame-ancestors 'self'; form-action 'self'", add only the addresses the app loads from, and prefer a nonce over 'unsafe-inline' for scripts.`,
    controls: BOUNDARY,
  },
  'framing-allowed': {
    severity: 'medium',
    title: 'Other sites can show the app in a frame',
    why: 'A site that frames the app can trick a signed-in visitor into clicking in it.',
    fix: `Add "frame-ancestors 'self'" to the Content-Security-Policy header, or 'none' when the app is never framed. For old browsers also send "X-Frame-Options: DENY" (SAMEORIGIN when the app frames itself).`,
    controls: BOUNDARY,
  },
  'nosniff-missing': {
    severity: 'low',
    title: 'No X-Content-Type-Options header',
    why: 'A browser may guess the type of a file and run an upload as a script.',
    fix: 'Send "X-Content-Type-Options: nosniff" with every answer.',
    controls: BOUNDARY,
  },
  'referrer-policy-missing': {
    severity: 'low',
    title: 'No Referrer-Policy header',
    why: 'Full addresses of pages, with what is in them, can be passed on to other sites.',
    fix: 'Send "Referrer-Policy: strict-origin-when-cross-origin".',
    controls: BOUNDARY,
  },
  'technology-disclosed': {
    severity: 'low',
    title: 'The X-Powered-By header names the software',
    why: 'It tells an attacker which known problems to try.',
    fix: 'Remove the X-Powered-By header: app.disable("x-powered-by") in Express, poweredByHeader: false in Next.js.',
    controls: BOUNDARY,
  },
  'session-cookie-not-secure': {
    severity: 'high',
    title: 'A session cookie is set without Secure',
    why: 'The browser also sends it over plain HTTP, where others on the network can read it and take over the session.',
    fix: 'Set the cookie with Secure, HttpOnly, SameSite=Lax (or Strict) and Path=/. Behind a proxy the framework may need to trust it first (app.set("trust proxy", 1) in Express). Give it the __Host- prefix when no subdomain needs it.',
    controls: [...ACCESS, ...TRANSMISSION],
  },
  'session-cookie-not-httponly': {
    severity: 'medium',
    title: 'A session cookie is set without HttpOnly',
    why: 'Any script on a page can read it and send it away.',
    fix: 'Set the cookie with HttpOnly, and read the session on the server only.',
    controls: ACCESS,
  },
  'cookie-samesite-missing': {
    severity: 'low',
    title: 'A session cookie is set without SameSite',
    why: 'Browsers differ in when they send it with a request that another site made.',
    fix: 'Set SameSite=Lax, or Strict when nobody has to arrive signed in from another site.',
    controls: ACCESS,
  },
  'cookie-not-secure': {
    severity: 'low',
    title: 'A cookie is set without Secure',
    why: 'The browser also sends it over plain HTTP, where others on the network can read it.',
    fix: 'Set the cookie with Secure.',
    controls: TRANSMISSION,
  },
  'data-without-sign-in': {
    severity: 'critical',
    title: 'A route that needs signing in gives its data to anyone',
    why: 'The feature map says the route needs signing in, and it answered a visitor who was not signed in with data.',
    fix: 'Check the session on the server before the route reads anything, and answer 401 without one. Cover it with a test that asks without a session. If the route is meant to be open, set requiresSignIn to false in .agent-hub/features.yaml.',
    controls: ACCESS,
  },
  'page-without-sign-in': {
    severity: 'high',
    title: 'A page that needs signing in opens for anyone',
    why: 'The feature map says the page needs signing in, and it answered a visitor who was not signed in with a page of its own.',
    fix: 'Check the session on the server before the page is rendered, and redirect to the sign-in page without one. Cover it with a test that asks without a session. If the page is meant to be open, set requiresSignIn to false in .agent-hub/features.yaml.',
    controls: ACCESS,
  },
  'stack-trace-shown': {
    severity: 'medium',
    title: 'An error page shows a stack trace',
    why: 'It shows visitors file paths, versions and how the code works.',
    fix: 'Show a plain error page in production, log the error on the server instead, and make sure the app runs in production mode (NODE_ENV=production, DEBUG off).',
    controls: ['SOC2-CC7.1'],
  },
} as const satisfies Record<string, LiveSiteRule>;

export type LiveSiteRuleId = keyof typeof rules;
export const LIVE_SITE_RULES: Record<LiveSiteRuleId, LiveSiteRule> = rules;

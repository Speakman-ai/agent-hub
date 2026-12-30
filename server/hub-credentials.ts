/**
 * Everything the Hub accepts as proof of who is calling, in one place, for code that
 * has to keep it from others. The production edge takes all of it out of a request
 * before an app sees it (`preview/production-edge-config.ts`).
 *
 * `hub-credentials.test.ts` reads the source and fails for a token, a header or a
 * secret setting that is missing here. A new kind of token begins with `ah`, some
 * letters and `_`, and is covered without a change.
 *
 * Not here, because nothing tells it from an app's own: the password of a person's
 * account.
 */
import { createHmac } from 'crypto';
import config from './config.js';
import { orgFleetTokens } from './finalize/runner-auth.js';
import { HUB_JWT_HEADER } from './jwt.js';
import { PREVIEW_COOKIE_PREFIX } from './preview-auth.js';
import { ACCESS_COOKIE_PREFIX } from './preview/pr-environment-share.js';
import { LOCAL_PAIRING_COOKIE } from '../shared/utils/localNetwork.js';

/** Expressions a whole credential matches. Go's RE2 reads them too. */
export const HUB_CREDENTIAL_SHAPES = [
  // Keys, tickets and tokens: `ahub_`, `ahlog_`, `ahhealth_`, `ahpair_` and so on.
  'ah[a-z]{1,12}_[A-Za-z0-9._~:-]{24,}',
  'rum_[A-Za-z0-9_-]{24,}',
  // Sign-ins and other tokens of `signJwt`.
  `${HUB_JWT_HEADER}\\..+`,
  // Runner agents (`signAgentToken`): two parts, the first beginning with `{"agentId":`.
  'eyJhZ2VudElkIjoi[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]{43}',
];

/** Beginnings of cookie names only the Hub uses. */
export const HUB_COOKIE_PREFIXES = [
  ACCESS_COOKIE_PREFIX,
  PREVIEW_COOKIE_PREFIX,
  LOCAL_PAIRING_COOKIE,
];

/** Beginnings of header names only the Hub uses, in lower case. */
export const HUB_HEADER_PREFIXES = ['x-agent-hub-', 'x-agenthub-'];

/** Settings that hold a secret someone presents to the Hub. */
export const HUB_SECRET_SETTINGS = [
  'AGENT_HUB_API_KEY',
  'AGENT_HUB_DEFAULT_PASSWORD',
  'AGENT_HUB_PRODUCTION_EDGE_TOKEN',
  'AGENT_HUB_PRODUCTION_MAIL_TOKEN',
  'AGENT_HUB_PRODUCTION_POOL_TOKEN',
  'AHLOG_TOKEN',
  'FINALIZE_RUNNER_FLEET_TOKEN',
  'FINALIZE_RUNNER_ORG_FLEET_TOKENS',
  'FINALIZE_RUNNER_TOKEN_SECRET',
] as const;

/** Secrets of this Hub that can be any text, so only their value tells them. */
export function configuredHubSecrets(env: NodeJS.ProcessEnv = process.env): string[] {
  const values = [
    // From the environment or config.json.
    config.apiKey as string | null | undefined,
    ...orgFleetTokens(env).map((t) => t.token),
    ...HUB_SECRET_SETTINGS.filter((name) => name !== 'FINALIZE_RUNNER_ORG_FLEET_TOKENS').map(
      (name) => env[name],
    ),
  ];
  // As a header would arrive: without white space around it.
  return [...new Set(values.map((v) => v?.trim()).filter((v): v is string => !!v))];
}

/** Hex characters of a fingerprint. */
const FINGERPRINT_LENGTH = 6;

/**
 * Enough of a secret's digest to recognize it, and too little to confirm a guess at
 * it: one in 16 million other texts has the same. For a machine that must not hold
 * the secret itself.
 */
export function hubSecretFingerprints(
  salt: string,
  secrets: readonly string[] = configuredHubSecrets(),
): string[] {
  return secrets
    .map((s) => createHmac('sha256', salt).update(s).digest('hex').slice(0, FINGERPRINT_LENGTH))
    .sort();
}

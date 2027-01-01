/**
 * Made-up GitHub tokens for tests, the preview fixture and the secret scan's
 * self-test, so that no token-like value is written down in the repo. Plain
 * JavaScript because `scripts/secret-scan-selftest.mjs` runs it in a CI job
 * that installs nothing.
 *
 * A GitHub token is a prefix, 30 random base62 characters and 6 base62
 * characters holding the CRC-32 of those 30.
 */
import { randomInt } from 'node:crypto';
import { crc32 } from 'node:zlib';

const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

function checksum(body) {
  let n = crc32(body);
  let out = '';
  for (let i = 0; i < 6; i++) {
    out = BASE62[n % 62] + out;
    n = Math.floor(n / 62);
  }
  return out;
}

/** True when `token` ends in the checksum GitHub would have given it. */
export function hasGithubChecksum(token) {
  const m = /^gh[pousr]_([0-9A-Za-z]{30})([0-9A-Za-z]{6})$/.exec(token);
  return m !== null && checksum(m[1]) === m[2];
}

/**
 * A token for tests of redaction and the like: right prefix and length, but
 * plainly fake. Its checksum is wrong, and it repeats too much for gitleaks'
 * GitHub rules (entropy below 3), so it needs no allowlist entry.
 */
export function fakeGithubToken(prefix) {
  return prefix + 'FAKE'.repeat(9);
}

/**
 * A random token in fully valid format, for samples a scanner must report.
 * Never commit, log or send one.
 */
export function randomGithubToken(prefix) {
  const body = Array.from({ length: 30 }, () => BASE62[randomInt(62)]).join('');
  return prefix + body + checksum(body);
}

/** The value git sends after `Authorization: basic` for a GitHub token. */
export function encodedGithubLogin(token) {
  return Buffer.from(`x-access-token:${token}`).toString('base64');
}

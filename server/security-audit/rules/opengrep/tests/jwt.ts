import jwt from 'jsonwebtoken';

export function userFromToken(token: string) {
  // ruleid: js-jwt-decode-without-verify
  const claims = jwt.decode(token) as { sub: string };
  return claims.sub;
}

export function verifiedUser(token: string, key: string) {
  // ok: js-jwt-decode-without-verify, js-jwt-none-algorithm, js-jwt-ignore-expiration
  const claims = jwt.verify(token, key, { algorithms: ['HS256'] });
  // ruleid: js-jwt-decode-without-verify
  const header = jwt.decode(token, { complete: true });
  return [header, claims];
}

export function swallowsVerifyFailure(token: string, key: string) {
  try {
    jwt.verify(token, key, { algorithms: ['HS256'] });
  } catch {
    // ignored
  }
  // ruleid: js-jwt-decode-without-verify
  return jwt.decode(token);
}

export function verifiesSomethingElse(token: string, refresh: string, key: string) {
  jwt.verify(refresh, key, { algorithms: ['HS256'] });
  // ruleid: js-jwt-decode-without-verify
  return jwt.decode(token);
}

export function lax(token: string, key: string) {
  // ruleid: js-jwt-none-algorithm
  jwt.verify(token, key, { algorithms: ['HS256', 'none'] });
  // ruleid: js-jwt-ignore-expiration
  jwt.verify(token, key, { algorithms: ['HS256'], ignoreExpiration: true });
}

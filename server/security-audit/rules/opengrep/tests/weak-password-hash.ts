import crypto from 'crypto';

export function hashes(password: string, body: string, user: { password: string }) {
  // ruleid: js-weak-password-hash
  const a = crypto.createHash('md5').update(password).digest('hex');
  // ruleid: js-weak-password-hash
  const b = crypto.createHash('sha1').update(user.password).digest('hex');
  // ok: js-weak-password-hash
  const c = crypto.createHash('md5').update(body).digest('hex');
  // ok: js-weak-password-hash
  const d = crypto.createHash('sha256').update(password).digest('hex');
  return [a, b, c, d];
}

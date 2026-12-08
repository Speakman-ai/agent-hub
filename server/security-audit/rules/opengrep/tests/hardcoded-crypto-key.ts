import crypto from 'crypto';

export function seal(text: string, key: Buffer) {
  // ruleid: js-hardcoded-cipher-key
  const a = crypto.createCipheriv('aes-256-cbc', '0123456789abcdef0123456789abcdef', key);
  // ruleid: js-hardcoded-cipher-key
  const b = crypto.createCipheriv('aes-128-cbc', key, Buffer.from('0000000000000000', 'utf8'));
  // ok: js-hardcoded-cipher-key
  const c = crypto.createCipheriv('aes-256-gcm', key, crypto.randomBytes(12));
  return [a, b, c].map((x) => x.update(text));
}

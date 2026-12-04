import type { KeyCipher } from '../key-cipher.js';

/** Reversible stand-in for safeStorage whose ciphertext never contains the plaintext. */
export function fakeCipher(
  opts: { available?: boolean; backend?: string } = {},
): KeyCipher & { calls: number } {
  const c = {
    calls: 0,
    isEncryptionAvailable: () => opts.available ?? true,
    encryptString(plain: string) {
      c.calls += 1;
      return Buffer.from(`enc:${Buffer.from(plain).toString('hex')}`);
    },
    decryptString(buf: Buffer) {
      const s = buf.toString();
      if (!s.startsWith('enc:')) throw new Error('not ours');
      return Buffer.from(s.slice(4), 'hex').toString();
    },
    ...(opts.backend ? { getSelectedStorageBackend: () => opts.backend! } : {}),
  };
  return c;
}

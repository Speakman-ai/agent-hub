import { describe, expect, it } from 'vitest';
import { base64Bytes, bytesToBase64, bytesToUtf8, utf8Bytes, utf8Length } from './bytes';

describe('portable bytes', () => {
  it('round-trips text and base64 like Buffer', () => {
    const text = 'héllo 🌍';
    expect(utf8Length(text)).toBe(11);
    expect(bytesToUtf8(utf8Bytes(text))).toBe(text);
    const b64 = 'aMOpbGxvIPCfjI0=';
    expect(bytesToBase64(utf8Bytes(text))).toBe(b64);
    expect(bytesToUtf8(base64Bytes(b64))).toBe(text);
    expect(base64Bytes('aGk').length).toBe(2);
    expect(base64Bytes('').length).toBe(0);
    const big = new Uint8Array(100_000).map((_, i) => i % 256);
    expect(base64Bytes(bytesToBase64(big))).toEqual(big);
  });
});

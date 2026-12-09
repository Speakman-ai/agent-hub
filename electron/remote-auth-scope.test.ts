import { describe, expect, it } from 'vitest';
import { isAuthRecordUnexpired, urlOrigin } from './remote-auth-scope.js';

const NOW = Date.parse('2026-10-09T00:00:00Z');

describe('urlOrigin', () => {
  it('lowercases http(s) origins and rejects other schemes', () => {
    expect(urlOrigin('https://ACME.example.com/x')).toBe('https://acme.example.com');
    expect(urlOrigin('http://acme.example.com/x')).not.toBe(urlOrigin('https://acme.example.com'));
    expect(urlOrigin('file:///tmp')).toBeNull();
    expect(urlOrigin('not a url')).toBeNull();
    expect(urlOrigin(null)).toBeNull();
  });
});

describe('isAuthRecordUnexpired', () => {
  it('accepts a record with no expiry or a future one, and refuses an expired one', () => {
    expect(isAuthRecordUnexpired({ token: 't' }, NOW)).toBe(true);
    expect(isAuthRecordUnexpired({ token: 't', expiresAt: '2026-10-10T00:00:00Z' }, NOW)).toBe(
      true,
    );
    expect(isAuthRecordUnexpired({ token: 't', expiresAt: '2026-10-08T00:00:00Z' }, NOW)).toBe(
      false,
    );
    expect(isAuthRecordUnexpired(null, NOW)).toBe(false);
  });
});

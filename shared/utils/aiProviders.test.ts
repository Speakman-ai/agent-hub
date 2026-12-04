import { describe, it, expect } from 'vitest';
import { isAiProviderId, sameOrigin, validateCustomBaseUrl } from './aiProviders';

describe('validateCustomBaseUrl', () => {
  it('accepts https and strips the trailing slash', () => {
    expect(validateCustomBaseUrl(' https://api.example.com/v1/ ')).toEqual({
      ok: true,
      url: 'https://api.example.com/v1',
    });
  });

  it.each([
    'http://localhost:11434/v1',
    'http://127.0.0.1:1234/v1',
    'http://[::1]:8080/v1',
    'http://ollama.localhost/v1',
  ])('allows plain http on loopback: %s', (url) => {
    expect(validateCustomBaseUrl(url).ok).toBe(true);
  });

  it.each([
    ['http://models.example.com/v1', /https/],
    ['http://192.168.1.5:11434/v1', /https/],
    ['ftp://example.com', /https/],
    ['https://user:pw@example.com/v1', /user name and password/],
    ['https://user@example.com/v1', /user name and password/],
    ['https://example.com/v1?key=abc', /query/],
    ['not a url', /valid URL/],
    ['', /Enter/],
  ])('rejects %s', (url, error) => {
    const res = validateCustomBaseUrl(url);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toMatch(error);
  });

  it('recognises provider ids', () => {
    expect(isAiProviderId('gemini')).toBe(true);
    expect(isAiProviderId('claude-ai')).toBe(false);
  });

  it('compares origins, not paths', () => {
    expect(sameOrigin('https://a.example.com/v1', 'https://a.example.com/v2')).toBe(true);
    expect(sameOrigin('https://a.example.com/v1', 'https://b.example.com/v1')).toBe(false);
    expect(sameOrigin('http://localhost:1/v1', 'http://localhost:2/v1')).toBe(false);
    expect(sameOrigin('https://a.example.com', null)).toBe(false);
  });
});

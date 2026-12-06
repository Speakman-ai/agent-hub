import { describe, expect, it } from 'vitest';
import { embeddablePreviewHeaders } from './preview-frame-headers.js';

const HUB = 'http://192.168.50.45';
const isHubPage = (url: string) => new URL(url).origin === HUB;

function req(overrides: Partial<Parameters<typeof embeddablePreviewHeaders>[0]> = {}) {
  return {
    url: 'http://localhost:3000/login/?next=/',
    resourceType: 'subFrame',
    topUrl: `${HUB}/#/chat`,
    responseHeaders: {
      'Content-Type': ['text/html; charset=utf-8'],
      'X-Frame-Options': ['DENY'],
      'Content-Security-Policy': ["default-src 'self'; frame-ancestors 'none'"],
    },
    ...overrides,
  };
}

describe('embeddablePreviewHeaders', () => {
  it('lets a Hub page frame a local Django app that forbids framing', () => {
    expect(embeddablePreviewHeaders(req(), isHubPage)).toEqual({
      'Content-Type': ['text/html; charset=utf-8'],
      'Content-Security-Policy': ["default-src 'self'"],
    });
  });

  it('drops a CSP header that only held frame-ancestors', () => {
    const out = embeddablePreviewHeaders(
      req({ responseHeaders: { 'content-security-policy': ["frame-ancestors 'self'"] } }),
      isHubPage,
    );
    expect(out).toEqual({});
  });

  it('handles each comma-separated policy on its own', () => {
    const headers = (csp: string) =>
      embeddablePreviewHeaders(
        req({ responseHeaders: { 'Content-Security-Policy': [csp] } }),
        isHubPage,
      );
    expect(headers("default-src 'self', frame-ancestors 'none'")).toEqual({
      'Content-Security-Policy': ["default-src 'self'"],
    });
    expect(headers("frame-ancestors 'none', script-src 'none'")).toEqual({
      'Content-Security-Policy': ["script-src 'none'"],
    });
    expect(headers("img-src *; frame-ancestors 'none', script-src 'self'")).toEqual({
      'Content-Security-Policy': ["img-src *, script-src 'self'"],
    });
  });

  it('covers 127.x and ::1 targets', () => {
    for (const url of [
      'http://127.0.0.1:8000/',
      'http://[::1]:5173/',
      'http://app.localhost:3000/',
    ]) {
      expect(embeddablePreviewHeaders(req({ url }), isHubPage)).not.toBeNull();
    }
  });

  it('leaves top-level loads, non-loopback frames and non-Hub embedders alone', () => {
    expect(embeddablePreviewHeaders(req({ resourceType: 'mainFrame' }), isHubPage)).toBeNull();
    expect(embeddablePreviewHeaders(req({ url: 'https://example.com/' }), isHubPage)).toBeNull();
    expect(
      embeddablePreviewHeaders(req({ topUrl: 'https://evil.example/' }), isHubPage),
    ).toBeNull();
    expect(embeddablePreviewHeaders(req({ topUrl: null }), isHubPage)).toBeNull();
  });

  it('returns null when nothing blocks framing', () => {
    expect(
      embeddablePreviewHeaders(
        req({ responseHeaders: { 'Content-Security-Policy': ["default-src 'self'"] } }),
        isHubPage,
      ),
    ).toBeNull();
  });
});

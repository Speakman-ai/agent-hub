import { describe, expect, it } from 'vitest';
import {
  browserScreencastSurfaceOf,
  chatSessionIdOfBrowserRegistryId,
  previewBrowserRegistryId,
  scriptBrowserRegistryId,
  resolveChatBrowserScreencastTarget,
} from './browser-screencast-target.js';

function resolve(
  live: Array<'web' | 'preview' | 'script'>,
  extras: {
    previewOps?: number;
    webOps?: number;
    scriptOps?: number;
    lastDriven?: 'web' | 'preview' | 'script' | null;
  } = {},
) {
  const has = new Set(live);
  return resolveChatBrowserScreencastTarget('chat-1', {
    hasSession: (id) =>
      (id === 'chat-1' && has.has('web')) ||
      (id === 'preview:chat-1' && has.has('preview')) ||
      (id === 'script:chat-1' && has.has('script')),
    agentOpsInFlight: (id) => {
      if (id === 'preview:chat-1') return extras.previewOps ?? 0;
      if (id === 'script:chat-1') return extras.scriptOps ?? 0;
      if (id === 'chat-1') return extras.webOps ?? 0;
      return 0;
    },
    lastDriven: extras.lastDriven,
  });
}

describe('previewBrowserRegistryId', () => {
  it('prefixes the chat session id', () => {
    expect(previewBrowserRegistryId('abc')).toBe('preview:abc');
    expect(browserScreencastSurfaceOf('preview:abc')).toBe('preview');
    expect(browserScreencastSurfaceOf('abc')).toBe('web');
  });
});

describe('resolveChatBrowserScreencastTarget', () => {
  it('returns null when neither Chromium is live', () => {
    expect(resolve([])).toBeNull();
  });

  it('follows the only live surface', () => {
    expect(resolve(['preview'])).toEqual({ targetId: 'preview:chat-1', surface: 'preview' });
    expect(resolve(['web'])).toEqual({ targetId: 'chat-1', surface: 'web' });
  });

  it('prefers the surface with an in-flight agent op over last-driven / idle preview', () => {
    expect(resolve(['web', 'preview'], { webOps: 1, lastDriven: 'preview' })).toEqual({
      targetId: 'chat-1',
      surface: 'web',
    });
    expect(resolve(['web', 'preview'], { previewOps: 1, lastDriven: 'web' })).toEqual({
      targetId: 'preview:chat-1',
      surface: 'preview',
    });
  });

  it('stays on last-driven when both are idle', () => {
    expect(resolve(['web', 'preview'], { lastDriven: 'web' })).toEqual({
      targetId: 'chat-1',
      surface: 'web',
    });
  });

  it('prefers preview when both are idle with no last-driven hint', () => {
    expect(resolve(['web', 'preview'])).toEqual({
      targetId: 'preview:chat-1',
      surface: 'preview',
    });
  });

  it('follows the script browser while the agent script drives it', () => {
    expect(resolve(['web', 'preview', 'script'], { scriptOps: 1, lastDriven: 'web' })).toEqual({
      targetId: 'script:chat-1',
      surface: 'script',
    });
  });

  it('lets a tool op on web or preview win over a busy script browser', () => {
    expect(resolve(['web', 'script'], { scriptOps: 1, webOps: 1 })).toEqual({
      targetId: 'chat-1',
      surface: 'web',
    });
  });

  it('stays on the script browser once it was driven last', () => {
    expect(resolve(['web', 'script'], { lastDriven: 'script' })).toEqual({
      targetId: 'script:chat-1',
      surface: 'script',
    });
    expect(resolve(['script'])).toEqual({ targetId: 'script:chat-1', surface: 'script' });
  });
});

describe('scriptBrowserRegistryId', () => {
  it('maps registry ids back to their chat session', () => {
    expect(scriptBrowserRegistryId('abc')).toBe('script:abc');
    expect(browserScreencastSurfaceOf('script:abc')).toBe('script');
    expect(chatSessionIdOfBrowserRegistryId('script:abc')).toBe('abc');
    expect(chatSessionIdOfBrowserRegistryId('preview:abc')).toBe('abc');
    expect(chatSessionIdOfBrowserRegistryId('abc')).toBe('abc');
  });
});

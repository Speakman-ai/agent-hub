import { cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { browserTabLinkTarget, useLinksOpenInBrowserTab } from './codeViewLinks';

const APP = window.location.origin;

function anchor(href: string, attrs: Record<string, string> = {}) {
  const a = document.createElement('a');
  a.setAttribute('href', href);
  a.setAttribute('target', '_blank');
  for (const [k, v] of Object.entries(attrs)) a.setAttribute(k, v);
  const span = document.createElement('span');
  span.textContent = 'link';
  a.appendChild(span);
  document.body.appendChild(a);
  return { a, span };
}

function click(target: EventTarget, over: Partial<MouseEventInit> = {}) {
  return {
    target,
    button: 0,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    defaultPrevented: false,
    ...over,
  };
}

afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('browserTabLinkTarget', () => {
  it('takes an external http link, from a child of the anchor', () => {
    const { span } = anchor('https://example.com/docs');
    expect(browserTabLinkTarget(click(span), APP)).toBe('https://example.com/docs');
  });

  it('takes a loopback dev server link', () => {
    const { a } = anchor('http://127.0.0.1:5173/');
    expect(browserTabLinkTarget(click(a), APP)).toBe('http://127.0.0.1:5173/');
  });

  it('leaves in-app, non-web, download and modified clicks alone', () => {
    expect(browserTabLinkTarget(click(anchor('/projects/p').a), APP)).toBeNull();
    expect(browserTabLinkTarget(click(anchor('mailto:a@b.c').a), APP)).toBeNull();
    expect(
      browserTabLinkTarget(click(anchor('https://x.test/f.zip', { download: '' }).a), APP),
    ).toBeNull();
    const { a } = anchor('https://example.com');
    expect(browserTabLinkTarget(click(a, { metaKey: true }), APP)).toBeNull();
    expect(browserTabLinkTarget(click(a, { button: 1 }), APP)).toBeNull();
    expect(browserTabLinkTarget({ ...click(a), defaultPrevented: true }, APP)).toBeNull();
    expect(browserTabLinkTarget(click(document.body), APP)).toBeNull();
  });
});

describe('useLinksOpenInBrowserTab', () => {
  it('opens a clicked link in the Browser tab instead of a new window', async () => {
    const openUrl = vi.fn(async () => ({ ok: true as const }));
    const winOpen = vi.spyOn(window, 'open').mockImplementation(() => null);
    renderHook(() => useLinksOpenInBrowserTab(openUrl));
    const { span } = anchor('https://example.com/a');
    const ev = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    span.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
    expect(openUrl).toHaveBeenCalledWith('https://example.com/a', { focus: true });
    await Promise.resolve();
    expect(winOpen).not.toHaveBeenCalled();
  });

  it('falls back to the system browser when the Browser tab refuses', async () => {
    const openUrl = vi.fn(async () => ({ ok: false as const, error: 'refused' }));
    const winOpen = vi.spyOn(window, 'open').mockImplementation(() => null);
    renderHook(() => useLinksOpenInBrowserTab(openUrl));
    anchor('https://example.com/b').a.dispatchEvent(
      new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }),
    );
    await waitFor(() =>
      expect(winOpen).toHaveBeenCalledWith('https://example.com/b', '_blank', 'noopener'),
    );
  });

  it('does nothing without an editor', () => {
    renderHook(() => useLinksOpenInBrowserTab(null));
    const ev = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    anchor('https://example.com/c').a.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(false);
  });
});

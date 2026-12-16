import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CodeViewImageProvider, createOpenImageInEditor, imageFetchInit } from './codeViewImage';
import { MarkdownContent } from '../MarkdownRenderer';

const png = () => new Blob([new Uint8Array([9])], { type: 'image/png' });
const okResponse = () => ({ ok: true, blob: async () => png() });
const PAGE = 'https://app.example.com';
const HUB = 'https://hub.example.com';

function opener(
  fetchImpl: any,
  extra: Partial<Parameters<typeof createOpenImageInEditor>[0]> = {},
) {
  const send = vi.fn().mockResolvedValue({ ok: true });
  const open = createOpenImageInEditor({
    send,
    notify: vi.fn(),
    fetchImpl,
    pageOrigin: PAGE,
    hubBase: HUB,
    hubHeaders: () => ({ Authorization: 'Bearer t' }),
    ...extra,
  });
  return { open, send };
}

describe('imageFetchInit', () => {
  const headers = () => ({ Authorization: 'Bearer t' });
  it('matches credentials to the image origin', () => {
    expect(imageFetchInit('/uploads/a.png', PAGE, HUB, headers)).toEqual({
      credentials: 'same-origin',
    });
    expect(imageFetchInit(`${HUB}/uploads/a.png`, PAGE, HUB, headers)).toEqual({
      credentials: 'omit',
      headers: { Authorization: 'Bearer t' },
    });
    expect(imageFetchInit('https://img.cdn.net/a.png', PAGE, HUB, headers)).toEqual({
      credentials: 'omit',
      mode: 'cors',
    });
    expect(imageFetchInit('blob:https://app.example.com/1', PAGE, HUB, headers)).toEqual({});
  });
});

describe('createOpenImageInEditor', () => {
  it('reads a cross-origin Hub image with its auth headers and no cookies', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(okResponse());
    const { open, send } = opener(fetchImpl);
    expect(await open({ url: `${HUB}/uploads/a%20b.png` })).toBe(true);
    expect(fetchImpl).toHaveBeenCalledWith(`${HUB}/uploads/a%20b.png`, {
      credentials: 'omit',
      headers: { Authorization: 'Bearer t' },
    });
    const payload = send.mock.calls[0][0];
    expect(payload.name).toBe('a b.png');
    expect(payload.contentType).toBe('image/png');
    expect([...new Uint8Array(payload.bytes)]).toEqual([9]);
  });

  it('reads a public CORS image anonymously', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(okResponse());
    const { open, send } = opener(fetchImpl);
    expect(await open({ url: 'https://img.cdn.net/cat.png' })).toBe(true);
    expect(fetchImpl).toHaveBeenCalledWith('https://img.cdn.net/cat.png', {
      credentials: 'omit',
      mode: 'cors',
    });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('opens a web image without CORS in the session Browser tab', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
    const openUrl = vi.fn().mockResolvedValue({ ok: true });
    const { open, send } = opener(fetchImpl, { openUrl });
    expect(await open({ url: 'https://img.cdn.net/cat.png' })).toBe(true);
    expect(openUrl).toHaveBeenCalledWith('https://img.cdn.net/cat.png');
    expect(send).not.toHaveBeenCalled();
  });

  it('answers false for an unreadable image when there is no Browser tab', async () => {
    const { open } = opener(vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
    expect(await open({ url: 'https://img.cdn.net/cat.png' })).toBe(false);
  });

  it('uses the given type for untyped bytes and refuses non-images', async () => {
    const { open, send } = opener(vi.fn());
    const bytes = new Blob([new Uint8Array([1])]);
    expect(await open({ blob: bytes, name: 'x.jpg', contentType: 'image/jpeg' })).toBe(true);
    expect(send.mock.calls[0][0].contentType).toBe('image/jpeg');
    expect(await open({ blob: bytes, name: 'x.txt', contentType: 'text/plain' })).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('reports the desktop app refusal and answers false so the caller falls back', async () => {
    const notify = vi.fn();
    const open = createOpenImageInEditor({
      send: vi
        .fn()
        .mockResolvedValue({ ok: false, error: 'The editor for this session is not open.' }),
      notify,
    });
    expect(await open({ blob: png() })).toBe(false);
    expect(notify).toHaveBeenCalledWith('The editor for this session is not open.');
  });
});

describe('inline chat images', () => {
  it('open in the editor on click in the Code view', async () => {
    const openImage = vi.fn().mockResolvedValue(true);
    render(
      <CodeViewImageProvider value={openImage}>
        <MarkdownContent content="![diagram](https://hub.example.com/uploads/d.png)" />
      </CodeViewImageProvider>,
    );
    fireEvent.click(screen.getByAltText('diagram'));
    await waitFor(() =>
      expect(openImage).toHaveBeenCalledWith({
        url: 'https://hub.example.com/uploads/d.png',
        name: 'diagram',
      }),
    );
  });

  it('open the image address when the editor cannot take them', async () => {
    const openWindow = vi.spyOn(window, 'open').mockReturnValue(null);
    render(
      <CodeViewImageProvider value={vi.fn().mockResolvedValue(false)}>
        <MarkdownContent content="![diagram](https://img.cdn.net/d.png)" />
      </CodeViewImageProvider>,
    );
    fireEvent.click(screen.getByAltText('diagram'));
    await waitFor(() =>
      expect(openWindow).toHaveBeenCalledWith(
        'https://img.cdn.net/d.png',
        '_blank',
        'noopener,noreferrer',
      ),
    );
    openWindow.mockRestore();
  });

  it('stay plain images outside the Code view', () => {
    render(<MarkdownContent content="![diagram](https://hub.example.com/uploads/d.png)" />);
    expect(screen.getByAltText('diagram')).not.toHaveAttribute('title');
  });
});

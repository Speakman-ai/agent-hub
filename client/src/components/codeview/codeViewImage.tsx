import { createContext, useContext } from 'react';

/** An image the page shows (chat attachment, inline chat image, artifact) by URL or bytes. */
export type CodeViewImageSource = ({ url: string } | { blob: Blob }) & {
  name?: string;
  /** Used when the bytes carry no image type of their own. */
  contentType?: string;
};

/** Opens an image in the session's editor; resolves false when it could not, so the caller falls back. */
export type OpenImageInEditor = (source: CodeViewImageSource) => Promise<boolean>;

export interface CodeViewImagePayload {
  name: string;
  contentType: string;
  bytes: ArrayBuffer;
}

const CodeViewImageContext = createContext<OpenImageInEditor | null>(null);

export const CodeViewImageProvider = CodeViewImageContext.Provider;

/** Null outside the Code view, or while its editor cannot take images. */
export function useOpenImageInEditor(): OpenImageInEditor | null {
  return useContext(CodeViewImageContext);
}

function nameFromUrl(url: string): string {
  try {
    const last = new URL(url, 'http://local').pathname.split('/').pop() ?? '';
    return decodeURIComponent(last);
  } catch {
    return '';
  }
}

type OpenResult = { ok: true } | { ok: false; error: string };

export interface OpenImageDeps {
  send: (payload: CodeViewImagePayload) => Promise<OpenResult>;
  notify: (message: string) => void;
  /** The session's Browser tab, for a web image whose bytes the page may not read. */
  openUrl?: ((url: string) => Promise<OpenResult>) | null;
  fetchImpl?: typeof fetch;
  /** The page's origin and the Hub's base URL (empty when the Hub is the page's origin). */
  pageOrigin?: string;
  hubBase?: string;
  hubHeaders?: () => Record<string, string>;
}

function originOf(url: string, base?: string): string | null {
  try {
    return new URL(url, base).origin;
  } catch {
    return null;
  }
}

/**
 * How to read an image's bytes. The page's own origin sends its cookies; the
 * Hub on another origin takes its auth headers without cookies (its CORS
 * allows no credentials); any other host is read anonymously, which works
 * only when it allows CORS.
 */
export function imageFetchInit(
  url: string,
  pageOrigin: string,
  hubBase: string,
  hubHeaders: () => Record<string, string>,
): RequestInit {
  if (/^(blob|data):/i.test(url)) return {};
  const origin = originOf(url, pageOrigin);
  if (origin === pageOrigin) return { credentials: 'same-origin' };
  if (hubBase && origin === originOf(hubBase)) {
    return { credentials: 'omit', headers: hubHeaders() };
  }
  return { credentials: 'omit', mode: 'cors' };
}

async function readUrl(
  url: string,
  init: RequestInit,
  fetchImpl: typeof fetch,
): Promise<Blob | null> {
  try {
    const res = await fetchImpl(url, init);
    return res.ok ? await res.blob() : null;
  } catch {
    return null;
  }
}

/**
 * Builds the opener for the Code view: reads the image's bytes (an `<img>`
 * src the page already loads, or a fetched artifact blob) and hands them to
 * the desktop app, which writes them outside the worktree for the editor. A
 * web image the page cannot read (no CORS) opens in the session's Browser tab.
 */
export function createOpenImageInEditor(deps: OpenImageDeps): OpenImageInEditor {
  const fetchImpl = deps.fetchImpl ?? ((...args) => fetch(...args));
  const pageOrigin = deps.pageOrigin ?? window.location.origin;
  const hubBase = deps.hubBase ?? '';
  const hubHeaders = deps.hubHeaders ?? (() => ({}));
  const typeOf = (value: string | undefined) => (value || '').split(';')[0]!.trim().toLowerCase();

  const openInBrowser = async (url: string): Promise<boolean> => {
    const absolute = (() => {
      try {
        return new URL(url, pageOrigin).href;
      } catch {
        return '';
      }
    })();
    if (!deps.openUrl || !/^https?:/i.test(absolute)) return false;
    try {
      const result = await deps.openUrl(absolute);
      if (!result.ok) deps.notify(result.error);
      return result.ok;
    } catch {
      return false;
    }
  };

  return async (source) => {
    try {
      let blob: Blob;
      let name = source.name ?? '';
      if ('blob' in source) {
        blob = source.blob;
      } else {
        const read = await readUrl(
          source.url,
          imageFetchInit(source.url, pageOrigin, hubBase, hubHeaders),
          fetchImpl,
        );
        if (!read) return openInBrowser(source.url);
        blob = read;
        if (!name) name = nameFromUrl(source.url);
      }
      const contentType = typeOf(blob.type).startsWith('image/')
        ? typeOf(blob.type)
        : typeOf(source.contentType);
      if (!contentType.startsWith('image/')) return false;
      const result = await deps.send({ name, contentType, bytes: await blob.arrayBuffer() });
      if (!result.ok) {
        deps.notify(result.error);
        return false;
      }
      return true;
    } catch {
      return false;
    }
  };
}

import type { CodeViewSessionRef } from './code-view-host.js';

export const CODE_VIEW_OPEN_REQUEST = 'code-view:open-request';
export const CODE_VIEW_OPEN_READY = 'code-view:open-ready';

/** An explicit open selects the page's view. It must not start a second workbench. */
export function routeOpenToCodeView(
  target: CodeViewSessionRef,
  ready: boolean,
  page: {
    url: string;
    focus(): void;
    send(channel: string, target: CodeViewSessionRef): void;
  } | null,
): boolean {
  if (!ready || !page) return false;
  try {
    if (new URL(page.url).origin !== new URL(target.hubUrl).origin) return false;
  } catch {
    return false;
  }
  page.focus();
  page.send(CODE_VIEW_OPEN_REQUEST, target);
  return true;
}

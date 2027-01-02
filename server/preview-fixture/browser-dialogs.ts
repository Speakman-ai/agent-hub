import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { BrowserContext, Page } from 'playwright';
import { getContextFetchGuard, installContextFetchGuard } from '../browser-context-fetch-guard.js';
import { addBrowserLaunchHook } from '../browser.js';
import { currentDbHandle } from '../db.js';
import { getOrCreateBrowserProfile } from '../browser-profiles-store.js';
import { setBrowserDomainPolicy } from '../browser-domain-policy.js';
import { registerPreviewReactRuntime } from '../preview/preview-react.js';
import {
  BROWSER_DIALOG_PAGE,
  BROWSER_DIALOG_SECOND_PAGE,
  BROWSER_DIALOG_SESSIONS,
} from './browser-dialog-page.js';

export const BROWSER_DIALOG_PUBLIC_URL = 'https://example.com/agent-hub-dialogs';

/** Only called by the preview seed. The browser steps and approvals stay real. */
export async function seedFixtureBrowserDialogs(projectId: string): Promise<() => Promise<void>> {
  const org = currentDbHandle();
  const sessions = BROWSER_DIALOG_SESSIONS.map(
    (name) =>
      org.db
        .prepare('SELECT id, owner_user_id FROM sessions WHERE agent_id = ? AND name = ?')
        .get(`${projectId}-dev`, name) as { id: string; owner_user_id: string | null } | undefined,
  );
  const [preview, web] = sessions;
  if (!preview || !web) throw new Error('Missing native dialog sample sessions');
  org.db.prepare('UPDATE sessions SET use_worktree = 0 WHERE id IN (?, ?)').run(preview.id, web.id);
  if (web.owner_user_id) {
    const profile = getOrCreateBrowserProfile({
      userId: web.owner_user_id,
      agentId: `${projectId}-dev`,
      projectId,
    });
    setBrowserDomainPolicy(profile.id, 'example.com', 'ask');
  }
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(req.url === '/next' ? BROWSER_DIALOG_SECOND_PAGE : BROWSER_DIALOG_PAGE);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  server.unref();
  const port = (server.address() as AddressInfo).port;
  const origin = `http://127.0.0.1:${port}`;
  const unregister = registerPreviewReactRuntime({
    getActiveBySessionId: (id) =>
      id === preview.id
        ? {
            id: `dialog-sample:${id}`,
            status: 'ready',
            port,
            url: origin,
            started_at: '',
            last_active_at: '',
          }
        : null,
    getLogTail: () => [],
    touchPreview: () => {},
    serverReachableUrlForPort: () => origin,
  });
  const unhook = addBrowserLaunchHook(async (browser) => {
    if (browser.id !== web.id) return;
    const context = browser.context as BrowserContext;
    const guard =
      getContextFetchGuard(context) ??
      (await installContextFetchGuard(context, await context.newCDPSession(browser.page as Page), {
        blockAdsTrackers: false,
      }));
    if (!guard.addResponse) throw new Error('Sample browser has no request guard');
    guard.addResponse((url) =>
      url.startsWith(BROWSER_DIALOG_PUBLIC_URL)
        ? { contentType: 'text/html', body: BROWSER_DIALOG_PAGE }
        : null,
    );
  });
  return async () => {
    unregister();
    unhook();
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  };
}

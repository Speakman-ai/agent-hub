import './test/setup.js';
import { existsSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Page } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  closeAllBrowserSessions,
  getBrowserSession,
  launchBrowserSession,
  resolveDefaultChromiumPath,
} from './browser.js';
import { runBrowserReActStep, type BrowserReActActionInput } from './browser-tools.js';
import { runPreviewReActStep, type PreviewRuntimeForReact } from './preview/preview-react.js';
import config from './config.js';
import { currentBrowserDialog } from './browser-dialogs.js';
import {
  BROWSER_DIALOG_PAGE,
  BROWSER_DIALOG_SECOND_PAGE,
} from './preview-fixture/browser-dialog-page.js';

const installed = existsSync((await resolveDefaultChromiumPath()) ?? '');

describe.skipIf(!installed && !process.env.AGENT_HUB_REQUIRE_BROWSER)(
  'native dialogs in Chromium',
  () => {
    let server: Server;
    let origin: string;
    let blockedServer: Server;
    let blockedOrigin: string;
    let blockedRequests = 0;
    beforeAll(async () => {
      blockedServer = createServer((_req, res) => {
        blockedRequests++;
        res.end('BLOCKED PRIVATE CONTENT');
      });
      await new Promise<void>((resolve) => blockedServer.listen(0, '127.0.0.1', resolve));
      blockedOrigin = `http://127.0.0.1:${(blockedServer.address() as AddressInfo).port}`;
      server = createServer((req, res) => {
        res.setHeader('content-type', 'text/html');
        res.end(
          req.url === '/next'
            ? BROWSER_DIALOG_SECOND_PAGE
            : BROWSER_DIALOG_PAGE.replaceAll('http://127.0.0.1:1', blockedOrigin),
        );
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    afterEach(() => closeAllBrowserSessions());
    afterAll(async () => {
      server?.close();
      blockedServer?.close();
    });
    const runtime = (): PreviewRuntimeForReact => ({
      getActiveBySessionId: () => ({
        id: 'sample',
        status: 'ready',
        url: origin,
        port: 1,
        started_at: '',
        last_active_at: '',
      }),
      getLogTail: () => [],
      touchPreview: () => {},
      serverReachableUrlForPort: () => origin,
    });
    const surfaces = ['preview', 'browser'] as const;
    describe.each(surfaces)('%s tool', (surface) => {
      const id = surface === 'preview' ? 'preview:dialogs' : 'dialogs';
      const page = () => getBrowserSession(id)!.page as Page;
      const step = (input: BrowserReActActionInput & { route?: string }) =>
        surface === 'preview'
          ? runPreviewReActStep('dialogs', input, { runtime: runtime() })
          : runBrowserReActStep(
              'dialogs',
              { ...input, ...(input.route ? { url: origin + input.route } : {}) },
              {},
              { allowOrigins: [origin] },
            );
      beforeEach(async () => {
        await launchBrowserSession({ id });
        expect((await step({ op: 'navigate', route: '/' })).hostExit).toBe(0);
      });

      it.each(['accept', 'dismiss'] as const)(
        'a window.confirm guarded button: %s',
        async (dialog) => {
          const result = await step({ op: 'click', target: '#confirm', dialog });
          expect(result.hostExit).toBe(0);
          expect(result.markdown).toContain(
            `Native confirm dialog opened: "Run the guarded action?"; ${dialog === 'accept' ? 'accepted' : 'dismissed'}.`,
          );
          await expect(page().locator('#guarded-state').textContent()).resolves.toBe(
            dialog === 'accept' ? 'Guarded action ran' : 'Guarded action has not run',
          );
        },
      );

      it('enters prompt text, reports alerts and leaves through beforeunload', async () => {
        const prompted = await step({
          op: 'click',
          target: '#prompt',
          dialog: 'accept',
          dialogText: 'Hello "Ada"',
        });
        expect(prompted.markdown).toContain(
          'Native prompt dialog opened: "What should the page say?"; accepted.',
        );
        expect(await page().locator('#prompt-value').textContent()).toBe('Hello "Ada"');
        expect(
          (await step({ op: 'click', target: '#alert', dialog: 'accept' })).markdown,
        ).toContain('Native alert dialog opened: "This is the sample alert."; accepted.');
        await step({ op: 'type', target: '#dirty', text: 'Edited' });
        const left = await step({ op: 'click', target: '#next', dialog: 'accept' });
        expect(left.markdown).toContain('Native beforeunload dialog opened:');
        expect(left.markdown).toContain('accepted.');
        expect(await page().locator('h1').textContent()).toBe('Second page');
      });

      it('dismisses an unanswered confirm and the next ordinary click still works', async () => {
        const pending = step({ op: 'click', target: '#confirm' });
        await vi.waitFor(() => expect(currentBrowserDialog(id)?.type).toBe('confirm'));
        const result = await pending;
        expect(result.markdown).toContain('dismissed because it was not answered');
        expect(currentBrowserDialog(id)).toBeNull();
        expect(await page().locator('#guarded-state').textContent()).toBe(
          'Guarded action has not run',
        );
        const ordinary = await step({ op: 'click', target: '#ordinary' });
        expect(ordinary.hostExit).toBe(0);
        expect(ordinary.markdown).not.toContain('Native ');
        expect(await page().locator('#ordinary-state').textContent()).toBe('Ordinary action ran');
      }, 25_000);

      it('does not let accepting a dialog open a blocked address', async () => {
        const requests: string[] = [];
        page().on('response', (response) => requests.push(response.url()));
        const result = await step({ op: 'click', target: '#blocked', dialog: 'accept' });
        expect(result.markdown).toContain(
          'Native confirm dialog opened: "Open the blocked address?"; accepted.',
        );
        expect(page().url()).not.toContain(blockedOrigin);
        expect(result.markdown).not.toContain('BLOCKED PRIVATE CONTENT');
        expect(blockedRequests).toBe(0);
        expect(requests.some((url) => url.startsWith(blockedOrigin))).toBe(false);
      });

      it.each([true, false])(
        'does not let an accepted confirm open a blocked popup (ad blocking %s)',
        async (blockAds) => {
          const before = config.browserBlockAdsTrackers;
          config.browserBlockAdsTrackers = blockAds;
          try {
            await closeAllBrowserSessions();
            await launchBrowserSession({ id });
          } finally {
            config.browserBlockAdsTrackers = before;
          }
          expect((await step({ op: 'navigate', route: '/' })).hostExit).toBe(0);
          blockedRequests = 0;
          const failed = page()
            .context()
            .waitForEvent('requestfailed', (request) => request.url() === `${blockedOrigin}/popup`);
          const result = await step({ op: 'click', target: '#blocked-popup', dialog: 'accept' });
          expect(result.markdown).toContain(
            'Native confirm dialog opened: "Open the blocked popup?"; accepted.',
          );
          // The popup did try, so zero requests means it was stopped, not late.
          await failed;
          expect(blockedRequests).toBe(0);
          expect(page().url()).toBe(`${origin}/`);
        },
      );

      if (surface === 'browser')
        it('keeps the network error of a navigation that failed by itself', async () => {
          const unused = createServer();
          await new Promise<void>((resolve) => unused.listen(0, '127.0.0.1', resolve));
          const dead = `http://127.0.0.1:${(unused.address() as AddressInfo).port}`;
          await new Promise((resolve) => unused.close(resolve));
          const result = await runBrowserReActStep(
            'dialogs',
            { op: 'navigate', url: dead },
            {},
            { allowOrigins: [origin, dead] },
          );
          expect(result.markdown).toContain('ERR_CONNECTION_REFUSED');
          expect(result.markdown).not.toContain('blocked address');
        });

      if (surface === 'browser')
        it('asks before a dialog-opening click and does nothing on denial', async () => {
          const gate = vi.fn(async () => ({
            proceed: false as const,
            markdown: 'Click refused by the person',
            hostDetail: 'denied',
            summary: 'Refused',
            halt: 'Denied',
          }));
          const input = { op: 'click', target: '#confirm', dialog: 'accept' as const };
          const refused = await runBrowserReActStep(
            'dialogs',
            input,
            {},
            { allowOrigins: [origin] },
            {},
            gate,
          );
          expect(gate).toHaveBeenCalledTimes(1);
          expect(refused.markdown).toContain('refused');
          expect(await page().locator('#guarded-state').textContent()).toBe(
            'Guarded action has not run',
          );
          expect(currentBrowserDialog(id)).toBeNull();
          const allowed = await runBrowserReActStep(
            'dialogs',
            input,
            {},
            { allowOrigins: [origin] },
            {},
            async () => ({ proceed: true, host: '127.0.0.1', notice: 'Approved once' }),
          );
          expect(allowed.markdown).toContain('accepted.');
          expect(await page().locator('#guarded-state').textContent()).toBe('Guarded action ran');
        });
    });
  },
);

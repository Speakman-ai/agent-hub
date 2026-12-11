import { describe, expect, it, vi } from 'vitest';
import { mockState } from '../test/vscode-mock.js';
import { createBrowserTab, registerBrowserTab, type BrowserTabPanel } from './browser-tab.js';

function fakePanel() {
  let onDispose: (() => void) | null = null;
  const panel = {
    reveal: vi.fn(),
    dispose: vi.fn(() => onDispose?.()),
    onDidDispose: (l: () => void) => {
      onDispose = l;
    },
  } satisfies BrowserTabPanel;
  return panel;
}

describe('the browser editor tab', () => {
  it('opens one tab and reveals it again instead of opening a second', () => {
    const panels: ReturnType<typeof fakePanel>[] = [];
    const tab = createBrowserTab(() => {
      const p = fakePanel();
      panels.push(p);
      return p;
    });
    tab.show();
    tab.show();
    expect(panels).toHaveLength(1);
    expect(panels[0].reveal).toHaveBeenCalledTimes(1);
    expect(tab.isOpen()).toBe(true);
  });

  it('opens a fresh tab after the person closed it', () => {
    const panels: ReturnType<typeof fakePanel>[] = [];
    const tab = createBrowserTab(() => {
      const p = fakePanel();
      panels.push(p);
      return p;
    });
    tab.show();
    panels[0].dispose();
    expect(tab.isOpen()).toBe(false);
    tab.show();
    expect(panels).toHaveLength(2);
  });

  it('opens and reveals in the background without taking focus', async () => {
    const created: boolean[] = [];
    const panel = fakePanel();
    const context = { subscriptions: [] as Array<{ dispose(): unknown }> };
    registerBrowserTab(context, (preserveFocus) => {
      created.push(preserveFocus);
      return panel;
    });
    await mockState.commands.get('agentHub.browser.showInBackground')!();
    expect(created).toEqual([true]);
    await mockState.commands.get('agentHub.browser.showInBackground')!();
    expect(panel.reveal).toHaveBeenLastCalledWith(true);
    await mockState.commands.get('agentHub.browser.show')!();
    expect(panel.reveal).toHaveBeenLastCalledWith(false);
    for (const d of context.subscriptions) d.dispose();
  });

  it('registers show and close as commands the app can run', async () => {
    const panel = fakePanel();
    const context = { subscriptions: [] as Array<{ dispose(): unknown }> };
    const tab = registerBrowserTab(context, () => panel);
    await mockState.commands.get('agentHub.browser.show')!();
    expect(tab.isOpen()).toBe(true);
    await mockState.commands.get('agentHub.browser.close')!();
    expect(panel.dispose).toHaveBeenCalled();
    expect(tab.isOpen()).toBe(false);
  });
});

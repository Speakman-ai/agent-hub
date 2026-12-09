import { vi } from 'vitest';
import { EventEmitter } from 'node:events';
import type { LoginWindowLike } from '../hub-login-window.js';

type NavListener = (event: { preventDefault(): void }, url: string) => void;

/** A fake BrowserWindow that records what the module does with it. */
export class FakeLoginWindow extends EventEmitter {
  static nextId = 1;
  closed = false;
  focused = 0;
  loaded: string[] = [];
  openHandler: ((d: { url: string }) => { action: 'deny' }) | null = null;
  nav = new Map<string, NavListener[]>();
  webContents: LoginWindowLike['webContents'];
  constructor(
    readonly opts: { partition: string; title: string },
    private loadResult: Promise<unknown> = Promise.resolve(),
  ) {
    super();
    const self = this;
    this.webContents = {
      id: FakeLoginWindow.nextId++,
      setWindowOpenHandler(h) {
        self.openHandler = h;
      },
      on(event, listener) {
        const list = self.nav.get(event) ?? [];
        list.push(listener as NavListener);
        self.nav.set(event, list);
        return this;
      },
    };
  }
  loadURL(url: string) {
    this.loaded.push(url);
    return this.loadResult;
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.emit('closed');
  }
  focus() {
    this.focused++;
  }
  isDestroyed() {
    return this.closed;
  }
  /** Fire a navigation; true when the module let it through. */
  navigate(kind: 'will-navigate' | 'will-redirect', url: string): boolean {
    let prevented = false;
    for (const l of this.nav.get(kind) ?? []) l({ preventDefault: () => (prevented = true) }, url);
    return !prevented;
  }
}

export function fakeLoginDeps() {
  const windows: FakeLoginWindow[] = [];
  const openExternal = vi.fn();
  const clearPartition = vi.fn();
  return {
    windows,
    openExternal,
    clearPartition,
    deps: {
      createWindow: (opts: { partition: string; title: string }) => {
        const w = new FakeLoginWindow(opts);
        windows.push(w);
        return w as unknown as LoginWindowLike;
      },
      openExternal,
      clearPartition,
    },
  };
}

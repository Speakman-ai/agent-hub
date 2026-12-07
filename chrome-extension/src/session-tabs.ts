/**
 * Which Chrome tabs belong to which Agent Hub session.
 *
 * Every session's tabs sit in one Chrome tab group titled with the session,
 * and only those tabs are recorded and readable: the inspector's `resolve`
 * returns the session's own tabs and recorder, so an op for one session never
 * sees another session's tabs or any tab the person did not put in a group.
 *
 * A tab joins a session in two ways: the agent opens it, or the person
 * attaches a tab they already have from the extension's popup. When the
 * session ends (archived, deleted, or the Hub says it is not the user's),
 * tabs the agent opened are closed and tabs the person attached are
 * ungrouped and left open; either way the group goes away. A tab the person
 * drags out of the group, closes, or stops debugging from Chrome's bar
 * leaves the session.
 *
 * The map is saved to `chrome.storage.session` so a restarted service worker
 * picks its tabs up again.
 */
import {
  createCaptureRecorder,
  type CaptureRecorder,
} from '../../shared/utils/devtoolsRecorder.js';
import type { InspectorBrowser, InspectorCapture } from '../../shared/utils/devtoolsInspector.js';
import {
  createDebuggerTarget,
  type ChromeDebuggerApi,
  type DebuggerTarget,
} from './debugger-target.js';

export interface TabLike {
  id?: number;
  url?: string;
  pendingUrl?: string;
  title?: string;
  status?: string;
  groupId?: number;
  active?: boolean;
}

export interface TabsApi {
  create(p: { url: string; active?: boolean }): Promise<TabLike>;
  get(tabId: number): Promise<TabLike>;
  group(p: { tabIds: number[]; groupId?: number }): Promise<number>;
  ungroup(tabIds: number[]): Promise<void>;
  remove(tabIds: number[]): Promise<void>;
}

export interface TabGroupsApi {
  update(
    groupId: number,
    p: { title?: string; color?: string; collapsed?: boolean },
  ): Promise<unknown>;
}

export interface SavedSessionTabs {
  sessions: Array<{
    sessionId: string;
    label: string;
    groupId: number | null;
    tabs: Array<{ tabId: number; opened: boolean }>;
  }>;
}

interface TabEntry {
  tabId: number;
  target: DebuggerTarget;
  title: string;
  url: string;
  loading: boolean;
  /** The agent opened it, so ending the session closes it. */
  opened: boolean;
  lastActive: number;
}

interface SessionEntry {
  sessionId: string;
  label: string;
  groupId: number | null;
  tabs: Map<number, TabEntry>;
  recorder: CaptureRecorder;
}

export interface SessionTabsDeps {
  tabs: TabsApi;
  tabGroups: TabGroupsApi;
  debuggerApi: ChromeDebuggerApi;
  save?: (state: SavedSessionTabs) => void;
  createRecorder?: () => CaptureRecorder;
  /** A tab joined a session and is being recorded (the drive ops watch it for the person's input). */
  onTabAttached?: (sessionId: string, tabId: number, target: DebuggerTarget) => void;
  now?: () => number;
  log?: (m: string) => void;
}

export const GROUP_COLOR = 'purple';
const NO_GROUP = -1;

export function groupTitle(label: string): string {
  const name = label.trim() || 'session';
  return `Agent Hub: ${name.length > 40 ? `${name.slice(0, 39)}…` : name}`;
}

export class SessionTabs {
  private readonly sessions = new Map<string, SessionEntry>();
  /**
   * Opening, attaching, closing and restoring all await Chrome, so they run
   * one at a time: a session closed while its tab is still being created
   * closes that tab too, instead of the late tab reopening the session.
   */
  private chain: Promise<unknown> = Promise.resolve();
  /** Tabs Chrome reported closed; ids are never reused, so a late attach can tell. */
  private readonly removed = new Set<number>();
  private readonly log: (m: string) => void;
  private readonly now: () => number;

  constructor(private readonly deps: SessionTabsDeps) {
    this.log = deps.log ?? (() => {});
    this.now = deps.now ?? Date.now;
  }

  sessionIds(): string[] {
    return [...this.sessions.keys()];
  }

  /** The title the session's group was given, or null for a session with no tabs here. */
  labelOf(sessionId: string): string | null {
    return this.sessions.get(sessionId)?.label ?? null;
  }

  /** The session a tab belongs to, or null. */
  sessionOfTab(tabId: number): string | null {
    for (const s of this.sessions.values()) if (s.tabs.has(tabId)) return s.sessionId;
    return null;
  }

  /** The tabs and recorder an op for `sessionId` may read; null when it has none. */
  resolve(
    sessionId: string,
  ): { browser: InspectorBrowser; capture: InspectorCapture | null } | null {
    const s = this.sessions.get(sessionId);
    if (!s || s.tabs.size === 0) return null;
    return {
      browser: {
        listTabs: () =>
          [...s.tabs.values()].map((t) => ({
            id: t.tabId,
            title: t.title,
            url: t.target.getURL() || t.url,
            loading: t.loading,
          })),
        state: () => {
          let best: TabEntry | null = null;
          for (const t of s.tabs.values()) if (!best || t.lastActive > best.lastActive) best = t;
          return { activeId: best?.tabId ?? null };
        },
      },
      capture: s.recorder,
    };
  }

  /** Put an existing tab in the session's group and start recording it. */
  attachTab(
    sessionId: string,
    tabId: number,
    opts: { label: string; opened?: boolean; keepGroup?: boolean },
  ): Promise<void> {
    return this.serial(() => this.attachNow(sessionId, tabId, opts));
  }

  private async attachNow(
    sessionId: string,
    tabId: number,
    opts: { label: string; opened?: boolean; keepGroup?: boolean },
  ): Promise<void> {
    const owner = this.sessionOfTab(tabId);
    if (owner === sessionId) return;
    if (owner) this.dropTab(owner, tabId, { ungroup: false });
    const tab = await this.deps.tabs.get(tabId);
    if (this.removed.has(tabId)) throw new Error('The tab was closed.');
    const s = this.session(sessionId, opts.label);
    if (!opts.keepGroup || tab.groupId === undefined || tab.groupId === NO_GROUP) {
      s.groupId = await this.group(s, tabId);
    } else {
      s.groupId = tab.groupId;
    }
    // Closed while it was being grouped: nothing to record.
    if (this.removed.has(tabId)) throw new Error('The tab was closed.');
    const target = createDebuggerTarget(tabId, this.deps.debuggerApi, {
      url: tab.url ?? tab.pendingUrl ?? '',
      onCanceledByUser: () => this.dropTab(sessionId, tabId, { ungroup: true }),
      log: this.log,
    });
    s.tabs.set(tabId, {
      tabId,
      target,
      title: tab.title ?? '',
      url: tab.url ?? tab.pendingUrl ?? '',
      loading: tab.status === 'loading',
      opened: !!opts.opened,
      lastActive: this.now(),
    });
    s.recorder.addTab(tabId, target);
    this.persist();
    try {
      this.deps.onTabAttached?.(sessionId, tabId, target);
    } catch (err) {
      this.log(`[chrome] tab ${tabId} watch failed: ${String((err as Error)?.message ?? err)}`);
    }
  }

  /** One of the session's tabs, for the drive ops; null when it is not the session's. */
  tabOf(
    sessionId: string,
    tabId: number,
  ): { tabId: number; target: DebuggerTarget; title: string; loading: boolean } | null {
    const t = this.sessions.get(sessionId)?.tabs.get(tabId);
    return t ? { tabId, target: t.target, title: t.title, loading: t.loading } : null;
  }

  /** The session's tab the agent works in when an op names none: the one used last. */
  activeTabOf(sessionId: string): number | null {
    let best: TabEntry | null = null;
    for (const t of this.sessions.get(sessionId)?.tabs.values() ?? []) {
      if (!best || t.lastActive > best.lastActive) best = t;
    }
    return best?.tabId ?? null;
  }

  /** The agent switched to one of the session's tabs. */
  markActive(sessionId: string, tabId: number): boolean {
    const t = this.sessions.get(sessionId)?.tabs.get(tabId);
    if (!t) return false;
    t.lastActive = this.now();
    return true;
  }

  /**
   * Close one of the session's tabs; false when it is not the session's.
   * `guard` runs in this queue right before the removal (nothing awaited
   * between it and the remove call); when it throws, the tab stays.
   */
  closeTab(sessionId: string, tabId: number, guard?: () => Promise<void>): Promise<boolean> {
    return this.serial(async () => {
      if (!this.sessions.get(sessionId)?.tabs.has(tabId)) return false;
      await guard?.();
      if (!this.sessions.get(sessionId)?.tabs.has(tabId)) return false;
      // Removed first, untracked after: a tab Chrome refused to close stays
      // the session's (still recorded and drivable), and the failure is reported.
      try {
        await this.deps.tabs.remove([tabId]);
      } catch (err) {
        if (!this.removed.has(tabId)) {
          throw new Error(
            `Chrome did not close the tab: ${String((err as Error)?.message ?? err)}`,
          );
        }
      }
      this.dropTab(sessionId, tabId, { ungroup: false });
      return true;
    });
  }

  /** The recorder of a session's tabs, for the network state `wait` reads. */
  recorderOf(sessionId: string): CaptureRecorder | null {
    return this.sessions.get(sessionId)?.recorder ?? null;
  }

  /** Open a page in a new background tab in the session's group. */
  openTab(sessionId: string, url: string, label: string): Promise<number> {
    return this.serial(async () => {
      const tab = await this.deps.tabs.create({ url, active: false });
      if (tab.id === undefined) throw new Error('Chrome did not open the tab.');
      try {
        await this.attachNow(sessionId, tab.id, { label, opened: true });
      } catch (err) {
        // Never leave an agent tab open outside its session's group.
        await this.deps.tabs.remove([tab.id]).catch(() => {});
        throw err;
      }
      return tab.id;
    });
  }

  /** The session ended: close what the agent opened, release what the person attached. */
  closeSession(sessionId: string): Promise<void> {
    return this.serial(() => this.closeNow(sessionId));
  }

  private async closeNow(sessionId: string): Promise<void> {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    this.sessions.delete(sessionId);
    const opened: number[] = [];
    const attached: number[] = [];
    for (const t of s.tabs.values()) {
      t.target.destroy();
      (t.opened ? opened : attached).push(t.tabId);
    }
    try {
      s.recorder.dispose();
    } catch {}
    this.persist();
    if (attached.length) await this.deps.tabs.ungroup(attached).catch(() => {});
    if (opened.length) await this.deps.tabs.remove(opened).catch(() => {});
  }

  /** Detach one tab from its session; optionally take it out of the group. */
  detachTab(tabId: number): void {
    const sessionId = this.sessionOfTab(tabId);
    if (sessionId) this.dropTab(sessionId, tabId, { ungroup: true });
  }

  onTabRemoved(tabId: number): void {
    this.removed.add(tabId);
    const sessionId = this.sessionOfTab(tabId);
    if (sessionId) this.dropTab(sessionId, tabId, { ungroup: false });
  }

  onTabUpdated(tabId: number, change: TabLike, tab: TabLike): void {
    const sessionId = this.sessionOfTab(tabId);
    if (!sessionId) return;
    const s = this.sessions.get(sessionId)!;
    const t = s.tabs.get(tabId)!;
    if (tab.title !== undefined) t.title = tab.title;
    if (tab.url !== undefined) {
      t.url = tab.url;
      t.target.setUrl(tab.url);
    }
    if (change.status !== undefined) t.loading = change.status === 'loading';
    // The person dragged it out of the group: it is no longer the session's.
    if (change.groupId !== undefined && s.groupId !== null && change.groupId !== s.groupId) {
      this.dropTab(sessionId, tabId, { ungroup: false });
    }
  }

  onTabActivated(tabId: number): void {
    const sessionId = this.sessionOfTab(tabId);
    if (!sessionId) return;
    const t = this.sessions.get(sessionId)!.tabs.get(tabId);
    if (t) t.lastActive = this.now();
  }

  onGroupRemoved(groupId: number): void {
    for (const s of this.sessions.values()) if (s.groupId === groupId) s.groupId = null;
    this.persist();
  }

  snapshot(): SavedSessionTabs {
    return {
      sessions: [...this.sessions.values()].map((s) => ({
        sessionId: s.sessionId,
        label: s.label,
        groupId: s.groupId,
        tabs: [...s.tabs.values()].map((t) => ({ tabId: t.tabId, opened: t.opened })),
      })),
    };
  }

  /** Pick saved tabs up again after the service worker restarted. Tabs that closed are skipped. */
  restore(saved: SavedSessionTabs | null | undefined): Promise<void> {
    return this.serial(() => this.restoreNow(saved));
  }

  private async restoreNow(saved: SavedSessionTabs | null | undefined): Promise<void> {
    for (const s of saved?.sessions ?? []) {
      for (const t of s.tabs) {
        try {
          const tab = await this.deps.tabs.get(t.tabId);
          if (s.groupId !== null && tab.groupId !== s.groupId) continue;
          await this.attachNow(s.sessionId, t.tabId, {
            label: s.label,
            opened: t.opened,
            keepGroup: true,
          });
        } catch (err) {
          this.log(
            `[chrome] tab ${t.tabId} not restored: ${String((err as Error)?.message ?? err)}`,
          );
        }
      }
    }
    this.persist();
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => {});
    return run;
  }

  private session(sessionId: string, label: string): SessionEntry {
    let s = this.sessions.get(sessionId);
    if (!s) {
      s = {
        sessionId,
        label,
        groupId: null,
        tabs: new Map(),
        recorder: (this.deps.createRecorder ?? (() => createCaptureRecorder({ log: this.log })))(),
      };
      this.sessions.set(sessionId, s);
    } else if (label) {
      s.label = label;
    }
    return s;
  }

  private async group(s: SessionEntry, tabId: number): Promise<number> {
    if (s.groupId !== null) {
      try {
        return await this.deps.tabs.group({ tabIds: [tabId], groupId: s.groupId });
      } catch {
        // The group closed (or moved window): start a new one.
      }
    }
    const groupId = await this.deps.tabs.group({ tabIds: [tabId] });
    await this.deps.tabGroups
      .update(groupId, { title: groupTitle(s.label), color: GROUP_COLOR })
      .catch(() => {});
    return groupId;
  }

  private dropTab(sessionId: string, tabId: number, opts: { ungroup: boolean }): void {
    const s = this.sessions.get(sessionId);
    const t = s?.tabs.get(tabId);
    if (!s || !t) return;
    s.tabs.delete(tabId);
    t.target.destroy();
    this.persist();
    if (opts.ungroup) void this.deps.tabs.ungroup([tabId]).catch(() => {});
  }

  private persist(): void {
    try {
      this.deps.save?.(this.snapshot());
    } catch {}
  }
}

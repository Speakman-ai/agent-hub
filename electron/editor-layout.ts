/** App-owned ah3 layout initialization. See docs/architecture/editor-layout.md. */
import { createHash, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { editorLayoutPage } from './editor-layout-page.cjs';
import { CODE_SERVER_VERSION } from './code-server-release.js';

type Records = Record<string, Record<string, string>>;
interface StoredLayouts {
  version: 1;
  profiles: Record<string, Records>;
  workspaces: Record<string, Record<string, string>>;
}
interface PageResult {
  records: Records;
  diagnostics: string[];
  workspaceDb: string;
}
export interface LayoutPage {
  loadURL(url: string): Promise<unknown>;
  executeJavaScript(script: string): Promise<unknown>;
  getURL(): string;
  isDestroyed(): boolean;
}

/** Reject unfamiliar records before either importing or replacing a checkpoint. */
function validateCheckpoint(data: StoredLayouts): void {
  const record = (v: unknown): v is Record<string, unknown> =>
    !!v && typeof v === 'object' && !Array.isArray(v);
  const validate = (values: unknown, workspace: boolean) => {
    if (!record(values)) throw new Error('Invalid saved layout records');
    for (const [key, value] of Object.entries(values)) {
      if (typeof value !== 'string') throw new Error('Invalid saved layout value');
      if (key === 'agentHub.layout.v1') {
        if (value !== '1') throw new Error('Unknown layout initializer version');
      } else if (workspace && key === 'workbench.sideBar.hidden') {
        if (value !== 'true' && value !== 'false')
          throw new Error('Invalid saved sidebar visibility');
      } else if (!workspace && key === 'workbench.panel.pinnedPanels') {
        const pins: unknown = JSON.parse(value);
        if (
          !Array.isArray(pins) ||
          pins.some(
            (p: unknown) =>
              !record(p) ||
              typeof p.id !== 'string' ||
              typeof p.pinned !== 'boolean' ||
              typeof p.visible !== 'boolean' ||
              (p.order !== undefined && (typeof p.order !== 'number' || !Number.isFinite(p.order))),
          )
        )
          throw new Error('Invalid saved panel pins');
        if (new Set(pins.map((p) => p.id)).size !== pins.length)
          throw new Error('Duplicate saved panel pins');
      } else throw new Error('Unknown saved layout record');
    }
  };
  if (!record(data.profiles) || !record(data.workspaces)) throw new Error('Invalid saved layout');
  for (const values of Object.values(data.workspaces)) validate(values, true);
  for (const profiles of Object.values(data.profiles)) {
    if (!record(profiles)) throw new Error('Invalid saved profiles');
    for (const [scope, values] of Object.entries(profiles)) {
      if (!/^global(?:-[\w-]+)?$/.test(scope) || scope === 'global-shared')
        throw new Error('Unknown saved profile scope');
      validate(values, false);
    }
  }
}

const keyOf = (value: string) => createHash('sha256').update(value).digest('hex');

/** One store/coordinator per Electron main process, shared by all hosted sessions. */
export function createEditorLayouts(file: string, log: (message: string) => void) {
  let state: StoredLayouts | undefined;
  let queue: Promise<unknown> = Promise.resolve();
  const activeOrigins = new Map<string, number>();
  const reported = new Set<string>();
  const warn = (message: string) => {
    if (reported.has(message)) return;
    reported.add(message);
    log(`[editor-layout] ${message}`);
  };
  function serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = queue.then(fn);
    queue = next.catch(() => {});
    return next;
  }
  async function read(): Promise<StoredLayouts> {
    if (state) return state;
    try {
      const data: unknown = JSON.parse(await fs.readFile(file, 'utf8'));
      if (
        !data ||
        typeof data !== 'object' ||
        !('version' in data) ||
        data.version !== 1 ||
        !('profiles' in data) ||
        !('workspaces' in data)
      )
        throw new Error('Unknown saved layout version');
      validateCheckpoint(data as StoredLayouts);
      state = data as StoredLayouts;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw err;
      }
      state = { version: 1, profiles: {}, workspaces: {} };
    }
    return state;
  }
  async function publish(next: StoredLayouts) {
    validateCheckpoint(next);
    await fs.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      await fs.writeFile(tmp, `${JSON.stringify(next)}\n`, { mode: 0o600 });
      await fs.rename(tmp, file);
      state = next;
    } finally {
      await fs.rm(tmp, { force: true });
    }
  }

  function forWorkbench(page: LayoutPage, identity: { profile: string; workspace: string }) {
    const profileKey = keyOf(identity.profile);
    const workspaceKey = keyOf(identity.workspace);
    let url: string | undefined;
    let origin: string | undefined;
    let baseline: Records = {};
    const reservedOrigins = new Set<string>();
    let timer: ReturnType<typeof setInterval> | undefined;
    let stopped = false;
    let closing = false;
    let loading: Promise<void> | undefined;
    let sampling: Promise<void> | undefined;
    let preparation: Promise<void> | undefined;
    async function run(op: 'read' | 'initialize', saved?: Records, profileWritable = false) {
      const result = (await page.executeJavaScript(
        `(${editorLayoutPage.toString()})(${JSON.stringify({ op, url, saved, profileWritable, profileOwner: profileKey, workspaceOwner: workspaceKey })})`,
      )) as PageResult;
      result.diagnostics.forEach(warn);
      return result;
    }
    async function save(records: Records) {
      await serial(async () => {
        const previous = await read();
        const next: StoredLayouts = structuredClone(previous);
        let changed = false;
        for (const [scope, values] of Object.entries(records)) {
          const target =
            scope === 'workspace'
              ? (next.workspaces[workspaceKey] ??= {})
              : ((next.profiles[profileKey] ??= {})[scope] ??= {});
          for (const [key, value] of Object.entries(values)) {
            if (baseline[scope]?.[key] === value) continue;
            target[key] = value;
            changed = true;
          }
        }
        if (changed) await publish(next);
        baseline = structuredClone(records);
      });
    }
    async function sample() {
      if (!url || page.isDestroyed()) return;
      if (sampling) return sampling;
      sampling = (async () => {
        await save((await run('read')).records);
      })()
        .catch((err: unknown) =>
          warn(`Could not save layout: ${String(err)}. Retry by reopening Code view.`),
        )
        .finally(() => {
          sampling = undefined;
        });
      return sampling;
    }
    return {
      load(editorUrl: string, loadEditor: (url: string) => Promise<void>) {
        loading = (async () => {
          if (CODE_SERVER_VERSION !== '4.146.0-ah3') {
            warn('Editor build has no verified layout adapter; defaults left unchanged.');
            return loadEditor(editorUrl);
          }
          clearInterval(timer);
          await sampling;
          url = editorUrl;
          origin = new URL(editorUrl).origin;
          try {
            await serial(async () => {
              if (stopped || closing || page.isDestroyed()) return;
              const profileWritable = !activeOrigins.has(origin!);
              if (!reservedOrigins.has(origin!)) {
                reservedOrigins.add(origin!);
                activeOrigins.set(origin!, (activeOrigins.get(origin!) ?? 0) + 1);
              }
              const stored = await read();
              // /healthz has no editor scripts. Its origin owns the IndexedDBs.
              await page.loadURL(`${origin}/healthz`);
              if (stopped || closing || page.isDestroyed()) return;
              const saved: Records = { ...stored.profiles[profileKey] };
              if (stored.workspaces[workspaceKey])
                saved.workspace = stored.workspaces[workspaceKey];
              const result = await run('initialize', saved, profileWritable);
              baseline = result.records;
            });
            const initial = baseline;
            baseline = {};
            await save(initial);
          } catch (err) {
            warn(
              `Initialization skipped: ${String(err)}. Saved state was not reset. Close Code views, repair editor-layout.json or the reported browser state, then restart Agent Hub.`,
            );
          }
          if (stopped || closing || page.isDestroyed()) return;
          await loadEditor(editorUrl);
          timer = setInterval(() => {
            if (page.getURL() === url) void sample();
          }, 2_000);
          timer.unref();
        })();
        return loading;
      },
      prepareClose() {
        if (!url || stopped || page.isDestroyed()) return Promise.resolve();
        if (preparation) return preparation;
        closing = true;
        clearInterval(timer);
        preparation = (async () => {
          await loading?.catch(() => {});
          await sampling;
          // Navigate only after the unsaved-files guard accepted closure. Unload
          // flushes the editor cache; the next transaction reads its final writes.
          try {
            await page.loadURL(`${origin}/healthz`);
            await sample();
          } catch (err) {
            warn(`Final layout save failed: ${String(err)}. The last checkpoint is retained.`);
          }
        })();
        return preparation;
      },
      dispose() {
        if (stopped) return;
        stopped = true;
        clearInterval(timer);
        for (const held of reservedOrigins) {
          const remaining = (activeOrigins.get(held) ?? 1) - 1;
          if (remaining > 0) activeOrigins.set(held, remaining);
          else activeOrigins.delete(held);
        }
        reservedOrigins.clear();
      },
    };
  }
  return { forWorkbench };
}
export type EditorLayouts = ReturnType<typeof createEditorLayouts>;

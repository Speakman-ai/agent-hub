/**
 * The Import Editor Settings window. One at a time: opening it again focuses
 * the open one. Its page (editor-import.html) walks source → preview →
 * Apply or Skip; the flow itself is in editor-import.ts.
 */
import { BrowserWindow } from 'electron';
import { parseImportChoices, type EditorImport } from './editor-import.js';
import { colors } from '../shared/designTokens.js';

export const EDITOR_IMPORT_CHANNELS = {
  start: 'editor-import:start',
  preview: 'editor-import:preview',
  apply: 'editor-import:apply',
  progress: 'editor-import:progress',
  close: 'editor-import:close',
} as const;

export type EditorImportOpenReason = 'first-launch' | 'menu';

export function createEditorImportWindows(opts: {
  flow: EditorImport;
  html: string;
  preload: string;
  log?: (message: string) => void;
}) {
  const log = opts.log ?? (() => {});
  let current: BrowserWindow | null = null;

  function open(reason: EditorImportOpenReason, parent?: BrowserWindow | null): void {
    if (current && !current.isDestroyed()) {
      current.show();
      current.focus();
      return;
    }
    const win = new BrowserWindow({
      width: 760,
      height: 680,
      minWidth: 560,
      minHeight: 420,
      title: 'Import Editor Settings',
      backgroundColor: colors.subtle,
      show: false,
      parent: parent && !parent.isDestroyed() ? parent : undefined,
      webPreferences: {
        preload: opts.preload,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    current = win;
    win.on('page-title-updated', (e) => e.preventDefault());
    win.once('ready-to-show', () => win.show());
    win.on('closed', () => {
      if (current === win) current = null;
    });
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (e) => e.preventDefault());

    const ipc = win.webContents.ipc;
    ipc.handle(EDITOR_IMPORT_CHANNELS.start, async () => ({
      reason,
      sources: await opts.flow.listSources(),
    }));
    ipc.handle(EDITOR_IMPORT_CHANNELS.preview, (_e, sourceId: unknown) =>
      opts.flow.preview(String(sourceId)),
    );
    ipc.handle(EDITOR_IMPORT_CHANNELS.apply, (_e, token: unknown, choices: unknown) =>
      opts.flow.apply(String(token), parseImportChoices(choices), (progress) => {
        if (!win.isDestroyed()) win.webContents.send(EDITOR_IMPORT_CHANNELS.progress, progress);
      }),
    );
    ipc.on(EDITOR_IMPORT_CHANNELS.close, () => {
      if (!win.isDestroyed()) win.close();
    });

    void win.loadFile(opts.html).catch((err: unknown) => {
      log(`[editor-import] page failed to load: ${(err as Error)?.message ?? err}`);
    });
  }

  /** The first-launch offer; see `claimOffer`. */
  async function offerOnce(parent: BrowserWindow | null): Promise<void> {
    try {
      if (await opts.flow.claimOffer()) open('first-launch', parent);
    } catch (err) {
      log(`[editor-import] offer failed: ${(err as Error)?.message ?? err}`);
    }
  }

  /**
   * First-run setup's import row: true when it may ask, using the same
   * shown-once flag as the first Code mode window, so the user is asked once
   * across both.
   */
  async function claimForSetup(): Promise<boolean> {
    try {
      return await opts.flow.claimOffer();
    } catch (err) {
      log(`[editor-import] setup offer failed: ${(err as Error)?.message ?? err}`);
      return false;
    }
  }

  return { open, offerOnce, claimForSetup };
}

import type { BrowserSession } from './browser.js';
import type { BrowserDialogNotice } from '../shared/utils/browserDialogs.js';

export interface BrowserDialogOptions {
  dialog?: 'accept' | 'dismiss' | 'leave';
  dialogText?: string;
}

export const BROWSER_DIALOG_WAIT_MS = 10_000;
export const BROWSER_DIALOG_ARGUMENTS =
  'Actions can answer a native dialog with `dialog:"accept"` or `dialog:"dismiss"`; `dialogText` supplies prompt text when accepting. Omit `dialog` (or use `"leave"`) to wait up to 10 seconds and dismiss it unanswered. Results report the dialog type, message and answer; the Agent browser pane shows it while open.';

export function parseBrowserDialogOptions(
  raw: Record<string, unknown>,
): BrowserDialogOptions | string {
  const dialog = raw.dialog;
  if (dialog !== undefined && dialog !== 'accept' && dialog !== 'dismiss' && dialog !== 'leave') {
    return 'dialog must be accept, dismiss or leave';
  }
  if (
    raw.dialogText !== undefined &&
    (typeof raw.dialogText !== 'string' || raw.dialogText.length > 10_000 || dialog !== 'accept')
  ) {
    return 'dialogText must be a string of at most 10000 characters with dialog:"accept"';
  }
  return {
    ...(dialog === undefined ? {} : { dialog }),
    ...(raw.dialogText === undefined ? {} : { dialogText: raw.dialogText as string }),
  };
}

type Dialog = {
  type(): string;
  message(): string;
  page(): unknown;
  accept(text?: string): Promise<void>;
  dismiss(): Promise<void>;
};
type Source = {
  on(event: 'dialog', cb: (dialog: Dialog) => void): void;
  off(event: 'dialog', cb: (dialog: Dialog) => void): void;
};
type Answer = BrowserDialogNotice & { answer: string };
type Scope = {
  options: BrowserDialogOptions;
  answers: Answer[];
  pending: Set<Promise<void>>;
  deadline: number;
};
const controllers = new WeakMap<BrowserSession, { scope?: Scope; dispose(): void }>();
const open = new Map<string, { host: BrowserSession; notice: BrowserDialogNotice }>();
const listeners = new Set<(id: string) => void>();

export const currentBrowserDialog = (id: string): BrowserDialogNotice | null =>
  open.get(id)?.notice ?? null;
export function subscribeBrowserDialogs(listener: (id: string) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
function publish(host: BrowserSession, notice: BrowserDialogNotice | null): void {
  const id = host.id;
  if (notice) open.set(id, { host, notice });
  else if (open.get(id)?.host === host) open.delete(id);
  else return;
  for (const listener of listeners) {
    try {
      listener(id);
    } catch {
      /* A disconnected viewer cannot hold up a dialog. */
    }
  }
}

/** Installed before navigation, including dialogs from popups and between steps. */
export function installBrowserDialogs(host: BrowserSession): void {
  if (host.id.startsWith('script:') || controllers.has(host)) return;
  const source = (host.context ?? host.page) as Source | undefined;
  if (!source?.on || !source.off) return;
  const timers = new Map<ReturnType<typeof setTimeout>, () => void>();
  const controller = {
    scope: undefined as Scope | undefined,
    dispose: () => {
      source.off('dialog', opened);
      for (const [timer, wake] of timers) {
        clearTimeout(timer);
        wake();
      }
      timers.clear();
      publish(host, null);
      controllers.delete(host);
    },
  };
  const opened = (dialog: Dialog): void => {
    const scope = controller.scope;
    if (scope && scope.answers.length >= 20) {
      scope.answers[scope.answers.length - 1]!.answer += '; too many dialogs, closing browser';
      disposeBrowserDialogs(host);
      void host.close().catch(() => {});
      return;
    }
    const notice: BrowserDialogNotice = {
      type: dialog.type(),
      message: dialog.message().slice(0, 2000),
    };
    // A step's answer belongs to its page and first dialog only. A popup or a
    // second dialog cannot spend the same approval on another confirmation.
    const chosen =
      scope && scope.answers.length === 0 && dialog.page() === host.page
        ? scope.options.dialog
        : undefined;
    const answer: Answer = { ...notice, answer: '' };
    if (scope && scope.answers.length < 20) scope.answers.push(answer);
    publish(host, notice);
    const handle = async () => {
      if (!chosen || chosen === 'leave') {
        const wait = Math.max(
          0,
          Math.min(BROWSER_DIALOG_WAIT_MS, (scope?.deadline ?? Infinity) - Date.now()),
        );
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            timers.delete(timer);
            resolve();
          }, wait);
          timers.set(timer, resolve);
        });
      }
      const accepted = chosen === 'accept';
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          accepted ? dialog.accept(scope?.options.dialogText) : dialog.dismiss(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('Dialog answer timed out')), 2000);
          }),
        ]);
        answer.answer = accepted
          ? 'accepted'
          : chosen === 'dismiss'
            ? 'dismissed'
            : 'dismissed because it was not answered';
      } catch {
        answer.answer = 'could not be answered; closing browser to release the action';
        // Do not wait on another protocol call to a browser that stopped answering.
        void host.close().catch(() => {});
      } finally {
        clearTimeout(timer);
        if (open.get(host.id)?.notice === notice) publish(host, null);
      }
    };
    const task = handle();
    scope?.pending.add(task);
    void task.finally(() => scope?.pending.delete(task));
  };
  controllers.set(host, controller);
  source.on('dialog', opened);
}

export function disposeBrowserDialogs(host: BrowserSession): void {
  controllers.get(host)?.dispose();
}

/** Call only after the action's approval and navigation guards have been installed. */
export async function withBrowserDialogs<T extends { markdown: string }>(
  host: BrowserSession,
  options: BrowserDialogOptions,
  run: () => Promise<T>,
): Promise<T> {
  installBrowserDialogs(host);
  const controller = controllers.get(host);
  if (!controller) return run();
  if (controller.scope) throw new Error('A browser action is already handling dialogs');
  const scope: Scope = {
    options,
    answers: [],
    pending: new Set(),
    deadline: Date.now() + BROWSER_DIALOG_WAIT_MS,
  };
  controller.scope = scope;
  try {
    const result = await run();
    while (scope.pending.size) await Promise.all(scope.pending);
    if (!scope.answers.length) return result;
    return {
      ...result,
      markdown: [
        result.markdown,
        ...scope.answers.map(
          (a) => `Native ${a.type} dialog opened: ${JSON.stringify(a.message)}; ${a.answer}.`,
        ),
      ].join('\n'),
    };
  } finally {
    while (scope.pending.size) await Promise.all(scope.pending);
    controller.scope = undefined;
  }
}

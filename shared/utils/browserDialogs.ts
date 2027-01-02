/** Native dialog state mirrored beside the browser screencast. */
export interface BrowserDialogNotice {
  type: string;
  message: string;
}

export function parseBrowserDialogNotice(value: unknown): BrowserDialogNotice | null {
  if (!value || typeof value !== 'object') return null;
  const { type, message } = value as Record<string, unknown>;
  return typeof type === 'string' &&
    ['confirm', 'prompt', 'alert', 'beforeunload'].includes(type) &&
    typeof message === 'string'
    ? { type, message }
    : null;
}

export function browserDialogNoticeText(dialog: BrowserDialogNotice): string {
  return `Page has a ${dialog.type} dialog open: ${dialog.message}. Waiting for an answer; unanswered dialogs are dismissed within 10 seconds.`;
}

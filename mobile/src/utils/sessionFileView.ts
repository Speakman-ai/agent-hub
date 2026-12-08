export type SessionFileView =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'diff'; body: unknown }
  | { kind: 'text'; text: string }
  | { kind: 'notice'; message: string };

/** What a session file read shows: its text, or why it cannot be shown. */
export function fileReadView(body: any): SessionFileView {
  if (body?.binary) return { kind: 'notice', message: 'Binary file, nothing to show.' };
  if (body?.tooLarge) return { kind: 'notice', message: 'File is too large to show.' };
  if (body?.unsupportedEncoding)
    return { kind: 'notice', message: 'File is not in a text encoding this view reads.' };
  return { kind: 'text', text: typeof body?.content === 'string' ? body.content : '' };
}

import { sessionViewKey } from './sessionViewStorage';
import { useEffect, useState } from 'react';
import type { CodeEditorState } from '@shared/codeViewFiles';
import type { CodeViewApi, CodeViewSessionRef } from './codeViewModel';

export function sameStatusSession(a: CodeViewSessionRef, b: CodeViewSessionRef): boolean {
  return (
    sessionViewKey(a.hubUrl, a.projectId, a.sessionId) ===
    sessionViewKey(b.hubUrl, b.projectId, b.sessionId)
  );
}

/** Independent of the Files tree. Native pane focus never changes the retained active tab. */
export function useStatusEditor(api: CodeViewApi | null, ref: CodeViewSessionRef, active: boolean) {
  const [state, setState] = useState<CodeEditorState | null>(null);
  const [pane, setPane] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    setState(null);
    setPane(undefined);
    if (!active || !api) return;
    let live = true;
    let revision = 0;
    const off = api.onEditorState?.((event) => {
      if (!live || !sameStatusSession(event, ref)) return;
      revision++;
      setState(event.state);
    });
    const focusOff = api.onPaneFocus?.((event) => {
      if (
        !live ||
        !event.hubUrl ||
        !event.projectId ||
        !sameStatusSession({ ...event, hubUrl: event.hubUrl, projectId: event.projectId }, ref)
      )
        return;
      setPane(event.pane);
    });
    void api
      .files?.({ ...ref, op: 'state' })
      .then((reply) => {
        if (live && revision === 0 && reply.ok) setState(reply.state ?? null);
      })
      .catch(() => {});
    return () => {
      live = false;
      off?.();
      focusOff?.();
    };
  }, [api, ref, active]);
  return active && state?.focused === true && (pane === undefined || pane === 'editor')
    ? state
    : null;
}

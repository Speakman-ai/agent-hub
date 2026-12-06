import { useEffect, useRef, useState } from 'react';
import type { CodeEditorState } from '@shared/codeViewFiles';

/** A native-view blur must not remove a status button between pointer-down and click. */
export function useStatusInteraction(editor: CodeEditorState | null) {
  const [retained, setRetained] = useState(editor);
  const pressed = useRef(false);
  const latest = useRef(editor);
  latest.current = editor;
  useEffect(() => {
    if (editor) {
      setRetained(editor);
      return;
    }
    // Electron can deliver native blur just before the page's pointer-down.
    // One editor update interval lets that click acquire its target.
    const timer = setTimeout(() => {
      if (!pressed.current) setRetained(null);
    }, 40);
    return () => clearTimeout(timer);
  }, [editor]);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const release = () => {
      clearTimeout(timer);
      // Click follows pointer-up. Keep its target mounted through that dispatch.
      timer = setTimeout(() => {
        pressed.current = false;
        setRetained(latest.current);
      }, 0);
    };
    window.addEventListener('pointerup', release);
    window.addEventListener('pointercancel', release);
    window.addEventListener('blur', release);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('pointerup', release);
      window.removeEventListener('pointercancel', release);
      window.removeEventListener('blur', release);
    };
  }, []);
  return {
    editor: editor ?? retained,
    onPointerDown: () => {
      pressed.current = true;
    },
  };
}

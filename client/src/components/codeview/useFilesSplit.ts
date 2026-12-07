import { useEffect, useRef, useState, type PointerEvent } from 'react';
import { holdCodeViewWorkbench } from './codeViewModel';
import { readFilesSplit, saveFilesSplit } from './filesTreeModel';

export function useFilesSplit() {
  const [split, setSplit] = useState(readFilesSplit);
  const container = useRef<HTMLDivElement>(null);
  const files = useRef<HTMLDivElement>(null);
  const release = useRef<(() => void) | null>(null);
  const stop = () => {
    release.current?.();
    release.current = null;
  };
  useEffect(() => stop, []);
  return {
    split,
    container,
    files,
    separator: {
      role: 'separator',
      tabIndex: 0,
      'aria-label': 'Resize Sessions and Changes',
      'aria-orientation': 'horizontal' as const,
      'aria-valuemin': 20,
      'aria-valuemax': 80,
      'aria-valuenow': split,
      onPointerDown(e: PointerEvent<HTMLDivElement>) {
        if (e.button !== 0) return;
        e.preventDefault();
        stop();
        release.current = holdCodeViewWorkbench();
        e.currentTarget.setPointerCapture(e.pointerId);
      },
      onPointerMove(e: PointerEvent<HTMLDivElement>) {
        if (!release.current || !container.current) return;
        const rect = container.current.getBoundingClientRect();
        const height = (files.current?.getBoundingClientRect().bottom ?? rect.bottom) - rect.top;
        if (height) setSplit(saveFilesSplit(((e.clientY - rect.top) / height) * 100));
      },
      onPointerUp: stop,
      onPointerCancel: stop,
      onLostPointerCapture: stop,
      onKeyDown(e: React.KeyboardEvent) {
        if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
          e.preventDefault();
          e.stopPropagation();
          setSplit(saveFilesSplit(split + (e.key === 'ArrowUp' ? -5 : 5)));
        }
      },
    },
  };
}

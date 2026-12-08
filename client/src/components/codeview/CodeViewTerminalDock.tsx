import type { ReactNode } from 'react';
import { GripHorizontal } from 'lucide-react';
import { useResizablePaneHeight } from '../../hooks/useResizablePaneHeight';

export const CODE_VIEW_TERMINAL_HEIGHT_KEY = 'codeViewTerminalHeight';
export const CODE_VIEW_TERMINAL_DEFAULT_HEIGHT = 320;
export const CODE_VIEW_TERMINAL_MIN_HEIGHT = 120;

/** The session terminal docked under the Code view's diff, resized from its top edge. */
export default function CodeViewTerminalDock({ children }: { children: ReactNode }) {
  const { height, isResizing, handleProps } = useResizablePaneHeight({
    storageKey: CODE_VIEW_TERMINAL_HEIGHT_KEY,
    defaultHeight: CODE_VIEW_TERMINAL_DEFAULT_HEIGHT,
    min: CODE_VIEW_TERMINAL_MIN_HEIGHT,
  });
  return (
    <div
      className="relative shrink-0 border-t border-gray-800"
      style={{ height: `${height}px` }}
      data-testid="code-view-terminal"
    >
      <div
        {...handleProps}
        aria-label="Resize terminal height"
        title="Drag to resize terminal (double-click to reset)"
        className={`absolute inset-x-0 top-0 z-20 flex h-2 -translate-y-1/2 cursor-row-resize touch-none items-center justify-center transition-colors ${
          isResizing ? 'bg-sky-500/50' : 'hover:bg-sky-500/35'
        }`}
        data-testid="code-view-terminal-resize-handle"
      >
        <GripHorizontal
          size={12}
          className={isResizing ? 'text-sky-200' : 'text-gray-600'}
          aria-hidden
        />
      </div>
      <div className="h-full w-full">{children}</div>
    </div>
  );
}

import { SquareTerminal, X } from 'lucide-react';

/**
 * The terminal pane for a desktop-run session on a device other than its
 * machine. The shell runs on that machine and opens only in the desktop app
 * there, so this says where instead of trying to connect.
 */
export default function SessionTerminalUnavailable({
  reason,
  embedded = false,
  onClose,
}: {
  reason: string;
  embedded?: boolean;
  onClose?: () => void;
}) {
  const rootClassName = embedded
    ? 'flex h-full min-h-0 w-full flex-col bg-gray-950'
    : 'hidden lg:flex w-[600px] shrink-0 flex-col border-l border-gray-800 bg-gray-950';
  return (
    <div
      data-testid="session-terminal-unavailable"
      className={rootClassName}
      aria-label="Session terminal"
    >
      {!embedded && (
        <div className="flex items-center gap-2 border-b border-gray-800 bg-gray-900/70 px-3 py-2">
          <SquareTerminal size={15} className="shrink-0 text-cyan-300" />
          <span className="flex-1 text-xs font-semibold text-gray-100">Terminal</span>
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              className="text-gray-400 hover:text-gray-100"
              title="Close terminal pane"
              aria-label="Close terminal pane"
            >
              <X size={14} />
            </button>
          )}
        </div>
      )}
      <div className="flex flex-1 flex-col items-center justify-center p-6 text-center">
        <p className="text-sm font-medium text-gray-200">{reason}</p>
        <p className="mt-1 max-w-xs text-xs text-gray-500">
          This session's shell runs on that computer. Open the session in the Agent Hub desktop app
          there to use it.
        </p>
      </div>
    </div>
  );
}

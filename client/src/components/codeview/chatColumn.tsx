import type { MouseEvent } from 'react';
import { resolvePanelLink, type PanelLinkTarget } from '../../utils/navigation';
import { fileRefFromElement, type FileRef } from '../../utils/fileRef';

/**
 * Click handling for a compact session column: a file reference opens in the
 * editor, and a card, epic or wiki link on this Hub goes to `onOpenLink`
 * instead of navigating. Anything else keeps its normal behavior.
 */
export function panelClickCapture(
  event: MouseEvent<HTMLElement>,
  opts: {
    projectId: string;
    origin?: string;
    onOpenFile?: ((ref: FileRef) => void) | null;
    onOpenLink: (target: PanelLinkTarget) => void;
  },
): void {
  if (event.defaultPrevented || event.button !== 0) return;
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  if (opts.onOpenFile) {
    const ref = fileRefFromElement(event.target as Element | null);
    // A drag that selected text is not a click on the path.
    const selecting = !!window.getSelection?.()?.toString();
    if (ref && !selecting) {
      event.preventDefault();
      event.stopPropagation();
      opts.onOpenFile(ref);
      return;
    }
  }
  const anchor = (event.target as Element | null)?.closest?.('a[href]');
  if (!anchor) return;
  const target = resolvePanelLink(
    anchor.getAttribute('href'),
    opts.origin ?? window.location.origin,
    opts.projectId,
  );
  if (!target) return;
  event.preventDefault();
  event.stopPropagation();
  opts.onOpenLink(target);
}

export function CodeViewNoEpic({ loading }: { loading: boolean }) {
  return (
    <div
      className="code-pane-state flex flex-1 items-center justify-center p-6 text-center text-sm text-gray-500"
      data-testid="hub-panel-no-epic"
    >
      {loading ? 'Loading the session…' : 'This session is not linked to an epic.'}
    </div>
  );
}

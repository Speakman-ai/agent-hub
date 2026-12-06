import { describe, it, expect, vi, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { panelClickCapture } from './chatColumn';
import { MarkdownContent } from '../MarkdownRenderer';
import type { FileRef } from '../../utils/fileRef';

afterEach(cleanup);

function renderShell(children: React.ReactNode, onOpenFile: ((ref: FileRef) => void) | null) {
  const onOpenLink = vi.fn();
  render(
    <div
      data-testid="chat-column"
      data-code-mode-files={onOpenFile ? '' : undefined}
      onClickCapture={(event) =>
        panelClickCapture(event, {
          projectId: 'p',
          origin: 'https://hub.test',
          onOpenFile,
          onOpenLink,
        })
      }
    >
      {children}
    </div>,
  );
  return { onOpenLink };
}

describe('Chat column file references (Code mode)', () => {
  it('opens inline code paths from chat markdown in the editor', () => {
    const onOpenFile = vi.fn();
    renderShell(
      <MarkdownContent content={'Fixed in `server/index.ts:42:7`, see `obj.method`.'} />,
      onOpenFile,
    );
    fireEvent.click(screen.getByText('server/index.ts:42:7'));
    expect(onOpenFile).toHaveBeenCalledWith({ path: 'server/index.ts', line: 42, column: 7 });
    fireEvent.click(screen.getByText('obj.method'));
    expect(onOpenFile).toHaveBeenCalledTimes(1);
  });

  it('opens root-level file:line references', () => {
    const onOpenFile = vi.fn();
    renderShell(
      <MarkdownContent content={'See `package.json:42` and `README.md:7`.'} />,
      onOpenFile,
    );
    expect(screen.getByText('package.json:42').hasAttribute('data-file-ref')).toBe(true);
    fireEvent.click(screen.getByText('package.json:42'));
    fireEvent.click(screen.getByText('README.md:7'));
    expect(onOpenFile.mock.calls).toEqual([
      [{ path: 'package.json', line: 42 }],
      [{ path: 'README.md', line: 7 }],
    ]);
  });

  it('marks file-like inline code for styling and the panel as clickable', () => {
    renderShell(<MarkdownContent content={'`src/a.ts` and `npm test`'} />, vi.fn());
    expect(screen.getByText('src/a.ts').hasAttribute('data-file-ref')).toBe(true);
    expect(screen.getByText('npm test').hasAttribute('data-file-ref')).toBe(false);
    expect(screen.getByTestId('chat-column').hasAttribute('data-code-mode-files')).toBe(true);
  });

  it('opens relative markdown links to files, and leaves web and Hub links alone', () => {
    const onOpenFile = vi.fn();
    const { onOpenLink } = renderShell(
      <MarkdownContent
        content={
          '[a.ts](src/a.ts#L3) [docs](https://example.com/a.ts) [card](/projects/p/board?card=c1)'
        }
      />,
      onOpenFile,
    );
    fireEvent.click(screen.getByText('a.ts'));
    expect(onOpenFile).toHaveBeenCalledWith({ path: 'src/a.ts', line: 3 });
    fireEvent.click(screen.getByText('docs'));
    fireEvent.click(screen.getByText('card'));
    expect(onOpenFile).toHaveBeenCalledTimes(1);
    expect(onOpenLink).toHaveBeenCalledTimes(1);
  });

  it('opens extensionless and spaced files from links and diff headers', () => {
    const onOpenFile = vi.fn();
    renderShell(
      <>
        <MarkdownContent content={'[deploy](scripts/deploy) [comp](src/my%20component.tsx#L4)'} />
        <div data-file-path="/Users/me/My Projects/w/src/my component.tsx">
          <span>header</span>
        </div>
      </>,
      onOpenFile,
    );
    fireEvent.click(screen.getByText('deploy'));
    fireEvent.click(screen.getByText('comp'));
    fireEvent.click(screen.getByText('header'));
    expect(onOpenFile.mock.calls).toEqual([
      [{ path: 'scripts/deploy' }],
      [{ path: 'src/my component.tsx', line: 4 }],
      [{ path: '/Users/me/My Projects/w/src/my component.tsx' }],
    ]);
  });

  it('opens a file row marked with data-file-path', () => {
    const onOpenFile = vi.fn();
    renderShell(
      <div data-file-path="/w/session/src/b.py">
        <span>b.py</span>
      </div>,
      onOpenFile,
    );
    fireEvent.click(screen.getByText('b.py'));
    expect(onOpenFile).toHaveBeenCalledWith({ path: '/w/session/src/b.py' });
  });

  it('does nothing with paths without the desktop bridge (plain browser)', () => {
    renderShell(<MarkdownContent content={'`src/a.ts`'} />, null);
    expect(screen.getByTestId('chat-column').hasAttribute('data-code-mode-files')).toBe(false);
    // No handler to call and no error: the click is an ordinary click.
    fireEvent.click(screen.getByText('src/a.ts'));
  });
});

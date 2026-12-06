import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { useCodeViewHeld } from './codeview/useWorkbenchRect';

import { useWorkbenchOverlays } from './codeview/workbenchOverlay';
const slot = { current: document.createElement('div') };
beforeEach(() => {
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({
    x: 0,
    y: 0,
    left: 0,
    top: 0,
    width: 600,
    height: 400,
  } as DOMRect);
});
afterEach(() => vi.restoreAllMocks());

const TopBar = (await import('./TopBar')).default;

// What CodeViewFrame does while the Code view is on screen: hold the editor
// off screen for as long as an open menu or dialog asks for it.
function CodeViewProbe() {
  useWorkbenchOverlays(true, slot);
  return <div data-testid="held">{String(useCodeViewHeld())}</div>;
}

async function settle() {
  await act(async () => {
    await Promise.resolve();
  });
}

describe('<TopBar /> menus over the Code view', () => {
  it.each([
    ['model', /^Model: /],
    ['engine', /^Engine: /],
  ])('holds the editor while the %s menu is open', async (_name, title) => {
    render(
      <>
        <TopBar
          agent={{ id: 'a', name: 'Dev', color: '#8B5CF6', cwd: '/tmp' }}
          onNewSession={() => {}}
          onToggleSidebar={() => {}}
          sessionEngine="claude-code"
          onEngineChange={vi.fn()}
          sessionModel="claude-opus-5-5"
          onModelChange={vi.fn()}
          messages={[]}
          activeSessionId="s1"
          projectId="p"
          showToast={() => {}}
        />
        <CodeViewProbe />
      </>,
    );
    expect(screen.getByTestId('held').textContent).toBe('false');
    const trigger = screen.getAllByTitle(title)[0];
    fireEvent.click(trigger);
    await settle();
    expect(screen.getByTestId('held').textContent).toBe('true');
    fireEvent.click(trigger);
    await settle();
    expect(screen.getByTestId('held').textContent).toBe('false');
  });
});

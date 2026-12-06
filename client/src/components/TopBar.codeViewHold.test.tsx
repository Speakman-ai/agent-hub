import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useCodeViewHeld, useModalDialogHold } from './codeview/useWorkbenchRect';

const TopBar = (await import('./TopBar')).default;

// What CodeViewFrame does while the Code view is on screen: hold the editor
// off screen for as long as an open menu or dialog asks for it.
function CodeViewProbe() {
  useModalDialogHold(true);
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

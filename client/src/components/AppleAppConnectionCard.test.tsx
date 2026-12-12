import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import type { AppleAppStatus, AppleAutomationBridge } from '@shared/utils/appleAutomation';
import AppleConnectionsSection, { appleAutomationBridge } from './AppleAppConnectionCard';

function status(app: any, over: Partial<AppleAppStatus> = {}): AppleAppStatus {
  return { app, installed: true, permission: 'unknown', checkedAt: null, error: null, ...over };
}

function makeBridge(over: Partial<AppleAutomationBridge> = {}): AppleAutomationBridge {
  return {
    status: vi.fn(async () => ({
      ok: true as const,
      apps: [status('notes'), status('calendar', { permission: 'granted' }), status('mail')],
    })),
    check: vi.fn(async (app) => ({
      ok: true as const,
      status: status(app, { permission: 'granted' }),
    })),
    ...over,
  };
}

afterEach(() => {
  delete (window as any).electronAPI;
});

describe('AppleConnectionsSection', () => {
  it('renders nothing outside the Mac desktop app', () => {
    expect(appleAutomationBridge()).toBeNull();
    const { container } = render(<AppleConnectionsSection />);
    expect(container.innerHTML).toBe('');
  });

  it('shows one card per app with its permission state', async () => {
    render(<AppleConnectionsSection bridge={makeBridge()} />);
    for (const name of ['Notes', 'Calendar', 'Mail']) {
      expect(screen.getByRole('region', { name })).toBeInTheDocument();
    }
    await waitFor(() =>
      expect(screen.getByRole('region', { name: 'Calendar' })).toHaveTextContent('Access allowed'),
    );
    expect(screen.getByRole('region', { name: 'Notes' })).toHaveTextContent('Not checked yet');
  });

  it('runs Check access for that app and shows the result', async () => {
    const bridge = makeBridge();
    render(<AppleConnectionsSection bridge={bridge} />);
    await waitFor(() =>
      expect(screen.getByRole('region', { name: 'Notes' })).toHaveTextContent('Not checked yet'),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Check access to Notes' }));
    await waitFor(() =>
      expect(screen.getByRole('region', { name: 'Notes' })).toHaveTextContent('Access allowed'),
    );
    expect(bridge.check).toHaveBeenCalledWith('notes');
  });

  it('explains how to re-enable access when it was denied', async () => {
    const bridge = makeBridge({
      check: vi.fn(async (app) => ({
        ok: true as const,
        status: status(app, {
          permission: 'denied',
          error:
            'Agent Hub is not allowed to control Mail. Open System Settings > Privacy & Security > Automation, find Agent Hub, and turn on Mail. Then click Check access again.',
        }),
      })),
    });
    render(<AppleConnectionsSection bridge={bridge} />);
    await screen.findAllByText('Not checked yet');
    fireEvent.click(screen.getByRole('button', { name: 'Check access to Mail' }));
    const mail = screen.getByRole('region', { name: 'Mail' });
    await waitFor(() => expect(mail).toHaveTextContent('Access denied'));
    expect(mail).toHaveTextContent('System Settings > Privacy & Security > Automation');
  });

  it('disables Check access for an app that is not installed', async () => {
    const bridge = makeBridge({
      status: vi.fn(async () => ({
        ok: true as const,
        apps: [status('notes', { installed: false }), status('calendar'), status('mail')],
      })),
    });
    render(<AppleConnectionsSection bridge={bridge} />);
    await waitFor(() =>
      expect(screen.getByRole('region', { name: 'Notes' })).toHaveTextContent('Not installed'),
    );
    expect(screen.getByRole('button', { name: 'Check access to Notes' })).toBeDisabled();
  });

  it('uses the preload bridge when present', () => {
    const bridge = makeBridge();
    (window as any).electronAPI = { appleAutomation: bridge };
    expect(appleAutomationBridge()).toBe(bridge);
  });
});
